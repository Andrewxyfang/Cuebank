import {testExpertModel} from './expert-probe.js';
import {EXPERT_AUDIO,streamExpertAudio} from './expert-media.js';
import {randomUUID} from 'node:crypto';
import {lstat, mkdir, readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const TYPE = 'openai-compatible';
const legacyProviderId = /^cuebank-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const customProviderId = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const reservedProviderIds = new Set(['constructor', 'prototype', '__proto__']);
const isCustomProviderId = id => typeof id === 'string' && customProviderId.test(id) &&
  !id.startsWith('cuebank-') && !reservedProviderIds.has(id);
const isProviderId = id => typeof id === 'string' && (legacyProviderId.test(id) || isCustomProviderId(id));
const dashScopeHosts = new Set([
  'dashscope.aliyuncs.com', 'dashscope-intl.aliyuncs.com', 'dashscope-us.aliyuncs.com',
]);
const dashScopeWorkspaceHost = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:cn-beijing|ap-southeast-1|us-east-1|cn-hongkong|ap-northeast-1|eu-central-1)\.maas\.aliyuncs\.com$/;
const isDashScopeHost = hostname => dashScopeHosts.has(hostname) || dashScopeWorkspaceHost.test(hostname);
const dashScopeBaseUrl = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
const credentialRef = /^CUEBANK_EXPERT_[A-F0-9]{32}$/;
const modelId = /^[a-zA-Z0-9][a-zA-Z0-9._:/+@-]{0,179}$/;
const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);
const MAX_DISCOVERY_BYTES = 4 * 1024 * 1024;
const MAX_DISCOVERY_MODELS = 2000;
const DISCOVERY_TIMEOUT_MS = 8_000;
const customModels = [
  {id: 'custom', label: '自定义 OpenAI 兼容', baseUrl: '', models: []},
  {id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', models: [
    {id: 'gpt-4.1', label: 'GPT-4.1', inputModalities: ['text', 'image'], contextWindow: 1047576, maxOutputTokens: 32768},
  ]},
  {id: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', models: [
    {id: 'deepseek-chat', label: 'DeepSeek Chat', inputModalities: ['text'], contextWindow: 128000, maxOutputTokens: 8192},
  ]},
  {id: 'openrouter', label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', models: []},
  {id: 'dashscope', label: '阿里云百炼 (DashScope)', baseUrl: dashScopeBaseUrl, models: []},
];

const problem = (code, message, status = 400) => Object.assign(new Error(message), {code, status});
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasOnly = (value, allowed) => object(value) && Object.keys(value).every(key => allowed.includes(key));
const labelOf = (value, message) => {
  if (typeof value !== 'string' || value.length > 120 || !value.trim() || /[\x00-\x1f\x7f]/.test(value)) {
    throw problem('INVALID_EXPERT_PROVIDER', message);
  }
  return value.trim();
};

function normalizeEndpoint(value) {
  try {
    if (typeof value !== 'string' || value.length > 2048 || !/^https?:\/\//i.test(value) || /[\s\\?#]/u.test(value)) throw new Error();
    const url = new URL(value);
    if (url.username || url.password || (url.protocol !== 'https:' && !loopback.has(url.hostname))) throw new Error();
    const pathname = url.pathname.replace(/\/+$/, '');
    if (/\/chat\/completions$/i.test(pathname)) throw new Error();
    if (url.protocol === 'https:' && !url.port && isDashScopeHost(url.hostname) && pathname === '/compatible-mode') {
      return `${url.origin}/compatible-mode/v1`;
    }
    return `${url.origin}${pathname}`;
  } catch {
    throw problem('INVALID_EXPERT_ENDPOINT', '请输入 OpenAI 兼容 API 的基础地址。远程端点需使用 HTTPS，本机回环地址可以使用 HTTP。');
  }
}

function normalizeModels(models) {
  if (!Array.isArray(models) || models.length > 100) {
    throw problem('INVALID_EXPERT_MODELS', '最多可添加 100 个模型。');
  }
  const seen = new Set();
  return models.map(model => {
    if (!hasOnly(model, ['id', 'label', 'inputModalities', 'contextWindow', 'maxOutputTokens']) ||
        typeof model.id !== 'string' || !modelId.test(model.id) || seen.has(model.id)) {
      throw problem('INVALID_EXPERT_MODEL', '模型 ID 格式无效或重复。');
    }
    seen.add(model.id);
    const {id, contextWindow, maxOutputTokens, inputModalities = ['text']} = model;
    if (!Array.isArray(inputModalities) || !inputModalities.includes('text') ||
        inputModalities.length !== new Set(inputModalities).size || inputModalities.some(kind => !['text', 'image', 'audio'].includes(kind))) {
      throw problem('INVALID_EXPERT_MODEL_MODALITIES', '咨询模型必须支持文本，可另启用图片或音频。');
    }
    if (!Number.isSafeInteger(contextWindow) || contextWindow < 2 || contextWindow > 10_000_000 ||
        (maxOutputTokens !== undefined && (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > 10_000_000))) {
      throw problem('INVALID_EXPERT_MODEL_CONTEXT', '上下文窗口和最大输出必须填写有效的 Token 数。');
    }
    return {
      id, label: model.label === undefined ? id : labelOf(model.label, '模型名称无效。'),
      inputModalities: ['text','image','audio'].filter(kind=>inputModalities.includes(kind)),
      contextWindow,
      ...(maxOutputTokens === undefined ? {} : {maxOutputTokens}),
    };
  });
}

function audioProtocolOf(value='auto') {
  if (!['auto','dashscope','openai','disabled'].includes(value)) throw problem('INVALID_EXPERT_AUDIO_PROTOCOL','请选择有效的供应商音频协议。');
  return value;
}
function effectiveAudioProtocol(baseUrl,value) {
  const protocol=audioProtocolOf(value);
  return protocol==='auto'?(isDashScopeHost(new URL(baseUrl).hostname)?'dashscope':'openai'):protocol;
}
function normalizeProvider(input) {
  return {
    label: labelOf(input.label, '供应商名称无效。'),
    baseUrl: normalizeEndpoint(input.baseUrl),
    models: normalizeModels(input.models),
    audioProtocol: audioProtocolOf(input.audioProtocol),
  };
}

function checkKey(value) {
  if (value === undefined || value === null) return;
  if (typeof value !== 'string' || !/^[\x21-\x7e]{1,2048}$/.test(value)) {
    throw problem('INVALID_EXPERT_KEY', 'API Key 格式无效。');
  }
}

const discoveryError = (code, message, status = 422) => problem(`EXPERT_DISCOVERY_${code}`, message, status);

function parseListing(listing, key) {
  // Match DSH's standard OpenAI data array and enriched gateway models map.
  const isArray = Array.isArray(listing?.data);
  if (!isArray && !object(listing?.models)) {
    throw discoveryError('INVALID_RESPONSE', '供应商的模型列表格式不受支持，可手动添加模型。');
  }
  const rows = isArray ? listing.data.entries() : Object.entries(listing.models);
  const models = [];
  const seen = new Set();
  const reflectsKey = value => key !== undefined && value.includes(key);
  const capacity = (min, max, ...values) => values.find(value => Number.isSafeInteger(value) && value >= min && value <= max);
  for (const [alias, entry] of rows) {
    if (!object(entry)) continue;
    const id = isArray ? entry.id : alias || entry.id;
    if (typeof id !== 'string' || !modelId.test(id) || seen.has(id) || reflectsKey(id)) continue;
    seen.add(id);
    const label = [entry.label, entry.name, entry.display_name, entry.displayName].find(value =>
      typeof value === 'string' && value.length <= 120 && value.trim() && !/[\x00-\x1f\x7f]/.test(value) && !reflectsKey(value.trim()));
    const contextWindow = capacity(2, 10_000_000, entry.contextWindow, entry.context_window, entry.context_length,
      entry.max_input_tokens, entry.limit?.context);
    const maxOutputTokens = capacity(1, 10_000_000, entry.maxOutputTokens, entry.max_output_tokens,
      entry.maxTokens, entry.max_tokens, entry.limit?.output, entry.top_provider?.max_completion_tokens);
    const modalities = [entry.inputModalities, entry.input_modalities, entry.architecture?.input_modalities]
      .find(value => Array.isArray(value) && value.includes('text'));
    models.push({
      id,
      ...(label === undefined ? {} : {label: label.trim()}),
      ...(contextWindow === undefined ? {} : {contextWindow}),
      ...(maxOutputTokens === undefined ? {} : {maxOutputTokens}),
      ...(modalities === undefined ? {} : {inputModalities: ['text','image','audio'].filter(kind=>modalities.includes(kind))}),
    });
    if (models.length > MAX_DISCOVERY_MODELS) {
      throw discoveryError('RESPONSE_LIMIT', '供应商返回的模型过多，可手动添加模型。');
    }
  }
  return models;
}

async function fetchListingJson(url, {timeout, headers, budget, dashScope, native = false}) {
  let response;
  let reader;
  let bytes;
  try {
    response = await fetch(url, {method: 'GET', headers, redirect: 'manual', signal: timeout});
    if (response.status >= 300 && response.status < 400) {
      throw discoveryError('REDIRECT', '模型列表端点返回了重定向，请直接填写正确的 API 基础地址。');
    }
    if (response.status === 401 || response.status === 403) {
      const hint = dashScope
        ? '请检查百炼 API Key 是否与基础地址所属地域和业务空间匹配，以及该密钥是否有权读取模型列表。'
        : '请检查 Cuebank API Key 和模型列表读取权限。';
      throw discoveryError('AUTH', `供应商拒绝读取模型列表（${response.status}）。${hint}`);
    }
    if (response.status === 404) {
      const endpoint = native ? '/api/v1/models' : '/models';
      throw discoveryError('NOT_FOUND', `供应商的模型列表接口（GET ${endpoint}）返回 404。请检查 API 基础地址是否包含正确的版本路径（百炼使用 /compatible-mode/v1）。如果供应商不提供模型列表，可以手动添加模型。`);
    }
    if (!response.ok) {
      throw discoveryError('UPSTREAM', '供应商无法提供模型列表，请检查 API 基础地址，或手动添加模型。');
    }
    const tooLarge = () => discoveryError('RESPONSE_LIMIT', '供应商返回的模型列表过大，可手动添加模型。');
    if (Number(response.headers.get('content-length')) > budget.remaining) throw tooLarge();
    reader = response.body?.getReader();
    const chunks = [];
    let total = 0;
    if (reader) {
      for (;;) {
        const {done, value} = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > budget.remaining) throw tooLarge();
        chunks.push(value);
      }
    }
    budget.remaining -= total;
    bytes = Buffer.concat(chunks, total);
  } catch (error) {
    if (timeout.aborted) throw discoveryError('TIMEOUT', '获取模型列表超时，请重试。', 503);
    if (error.code?.startsWith?.('EXPERT_DISCOVERY_')) throw error;
    throw discoveryError('TRANSPORT', '无法连接模型供应商，请检查 API 基础地址与网络。', 503);
  } finally {
    // A failed probe must drop an unread upstream body without waiting for it.
    void (reader ? reader.cancel() : response?.body?.cancel())?.catch(() => {});
  }
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    throw discoveryError('INVALID_RESPONSE', '供应商未返回 JSON 模型列表，可手动添加模型。');
  }
}

async function fetchDashScopeListing(origin, options, key) {
  const pageSize = 100;
  const records = [];
  for (let page = 1; page <= MAX_DISCOVERY_MODELS / pageSize; page++) {
    const listing = await fetchListingJson(`${origin}/api/v1/models?page_no=${page}&page_size=${pageSize}`, {...options, native: true});
    const {output, success} = listing ?? {};
    if (success === false || !Array.isArray(output?.models) ||
        (output.page_no !== undefined && output.page_no !== page)) {
      throw discoveryError('INVALID_RESPONSE', '百炼原生接口未返回有效的模型列表，请检查业务空间或手动添加模型。');
    }
    const size = Number.isSafeInteger(output.page_size) && output.page_size > 0 ? output.page_size : pageSize;
    const total = Number.isSafeInteger(output.total) && output.total >= 0 ? output.total : undefined;
    if (records.length + output.models.length > MAX_DISCOVERY_MODELS || total > MAX_DISCOVERY_MODELS) {
      throw discoveryError('RESPONSE_LIMIT', '供应商返回的模型过多，可手动添加模型。');
    }
    records.push(...output.models);
    if (!output.models.length || (total === undefined ? output.models.length < size : page * size >= total)) {
      const data = records.flatMap(row => {
        if (!object(row)) return [];
        const {request_modality, response_modality} = row.inference_metadata ?? {};
        const asModalities = value => Array.isArray(value)
          ? value.filter(kind => typeof kind === 'string').map(kind => kind.toLowerCase())
          : undefined;
        const inputs = asModalities(request_modality);
        const outputs = asModalities(response_modality);
        if ((inputs?.length && !inputs.includes('text')) || (outputs?.length && !outputs.includes('text'))) return [];
        return [{id: row.model, name: row.name, input_modalities: inputs,
          context_window: row.model_info?.context_window, max_output_tokens: row.model_info?.max_output_tokens}];
      });
      return parseListing({data}, key);
    }
  }
  throw discoveryError('RESPONSE_LIMIT', '百炼模型列表超过分页上限，可手动添加模型。');
}

async function fetchModelListing(baseUrl, key) {
  const url = new URL(baseUrl);
  const dashScope = url.protocol === 'https:' && !url.port && isDashScopeHost(url.hostname);
  const options = {dashScope, timeout: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
    headers: {Accept: 'application/json'}, budget: {remaining: MAX_DISCOVERY_BYTES}};
  if (key !== undefined) options.headers.Authorization = `Bearer ${key}`;
  try {
    return parseListing(await fetchListingJson(`${baseUrl}/models`, options), key);
  } catch (error) {
    // Native discovery is documented separately. Reuse the key only at the
    // same origin on a recognized DashScope compatibility base URL.
    if (!dashScope || url.pathname !== '/compatible-mode/v1' ||
        !['EXPERT_DISCOVERY_NOT_FOUND', 'EXPERT_DISCOVERY_INVALID_RESPONSE'].includes(error.code)) throw error;
    return fetchDashScopeListing(url.origin, options, key);
  }
}

async function readProviders(filename) {
  try {
    if (!(await lstat(filename)).isFile()) throw new Error();
    const document = JSON.parse(await readFile(filename, 'utf8'));
    if (document?.version !== 1 || !Array.isArray(document.providers)) throw new Error();
    const seen = new Set();
    return document.providers.map(input => {
      if (!hasOnly(input, ['id', 'label', 'baseUrl', 'models', 'keyRef', 'audioProtocol']) ||
          !isProviderId(input.id) || seen.has(input.id) ||
          (input.keyRef !== undefined && (typeof input.keyRef !== 'string' || !credentialRef.test(input.keyRef)))) throw new Error();
      seen.add(input.id);
      return {id: input.id, ...normalizeProvider(input), ...(input.keyRef === undefined ? {} : {keyRef: input.keyRef})};
    });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw problem('EXPERT_MODEL_STORAGE', '无法读取 Cuebank 专家模型配置。', 503);
  }
}

const DEFAULT_EXPERT_MAX_OUTPUT_TOKENS = 64_000;

function toAdapterProfile(provider) {
  return {
    displayName: provider.label,
    api: 'openai-completions',
    baseURL: provider.baseUrl,
    // A named credential is required even for an unconfigured profile, so the
    // adapter fails before it can try ambient authentication.
    apiKeyEnv: provider.keyRef ?? 'CUEBANK_EXPERT_UNCONFIGURED',
    models: provider.models.map(model => ({
      id: model.id,
      name: model.label,
      input: model.inputModalities,
      contextWindow: model.contextWindow,
      // Keep automatic compaction and the SDK on the same explicit output cap.
      maxTokens: model.maxOutputTokens ?? DEFAULT_EXPERT_MAX_OUTPUT_TOKENS,
    })),
  };
}

const safeFailures = new Map(Object.entries({
  ABORTED: '咨询请求已取消。',
  AUTH: '供应商拒绝了 API Key，请检查 Cuebank 中配置的密钥。',
  MISSING_CREDENTIAL: '请先为此供应商设置 Cuebank API Key。',
  INVALID_CREDENTIAL: 'Cuebank 中配置的 API Key 无法使用。',
  CONTEXT_WINDOW_EXCEEDED: '咨询请求超过模型上下文容量。',
  EMPTY_RESPONSE: '模型没有返回内容。',
  INVALID_REQUEST: '供应商拒绝了咨询请求，请检查模型配置。',
  UNKNOWN_MODEL: '所选咨询模型已不可用。',
  NO_ADAPTER: '所选咨询供应商已不可用。',
  QUOTA: '供应商额度不足。',
  RATE_LIMIT: '供应商请求频率已达上限，请稍后再试。',
  SERVER: '供应商服务出错，请稍后再试。',
  STREAM_CLOSED: '模型响应流意外关闭。',
  TIMEOUT: '等待模型响应超时。',
  TRANSPORT: '无法与模型供应商通信。',
  IMAGE_OFFLOAD_REQUIRED: '当前请求包含的图片过多。',
  UNSUPPORTED_CONTENT: '所选模型不支持此咨询内容。',
}));

function safeFailure(failure, knownCodes) {
  // Gateway errors can contain arbitrary response bodies, including reflected
  // authentication headers. Persist only known DSH codes and fixed messages.
  const code = Object.hasOwn(knownCodes, failure?.code ?? '') ? failure.code : 'PI_AI_ERROR';
  const {offloadImages, status} = failure ?? {};
  return {
    code, message: safeFailures.get(code) ?? '模型供应商未能完成咨询请求。',
    ...(Number.isInteger(status) && status >= 100 && status <= 599 ? {status} : {}),
    ...(code === 'IMAGE_OFFLOAD_REQUIRED' && Number.isSafeInteger(offloadImages) && offloadImages > 0 ? {offloadImages} : {}),
  };
}

/** Cuebank's provider registry and a private DSH LLM/attachment composition. */
export function createExpertModels({directory, installDir = process.env.DSH_INSTALL_DIR}) {
  directory = resolve(directory);
  const filename = join(directory, 'providers.json');
  const credentialPath = join(directory, '.credentials.yaml');
  const requireDsh = installDir ? createRequire(join(installDir, 'package.json')) : createRequire(import.meta.url);
  const load = async name => import(pathToFileURL(requireDsh.resolve(`@deepseek-ai/${name}`)).href);
  let lifetime;
  let closed = false;
  let closing;
  let mutations = Promise.resolve();

  async function compose() {
    const [{Context}, llm, credentialStore, {credentialKey}, attachments, adapter, env, atomic] = await Promise.all([
      'cordis', 'dsh-llm', 'dsh-credentials-local', 'dsh-credentials', 'dsh-attachment-local', 'dsh-llm-pi-ai', 'dsh-launch-environment', 'dsh-atomic-write',
    ].map(load));
    const recordKey = ref => credentialKey('cuebank', `key-${ref.slice('CUEBANK_EXPERT_'.length).toLowerCase()}`);
    // The DSH adapter reads a reference. Map only Cuebank's generated
    // references to its own durable records, with no ambient-key fallback.
    class CuebankCredentials extends credentialStore.LocalCredentialProvider {
      async resolve(ref) {
        if (!credentialRef.test(ref)) return;
        const record = await this.readRecord(recordKey(ref));
        if (record?.kind === 'api-key' && record.key) return {value: record.key, source: 'file'};
      }
    }
    const root = new Context();
    try {
      await mkdir(directory, {recursive: true, mode: 0o700});
      if (!(await lstat(directory)).isDirectory()) throw new Error();
      const credentialFile = await lstat(credentialPath).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (credentialFile && !credentialFile.isFile()) throw new Error();
      root.provide('launchEnvironment', env.createLaunchEnvironmentSnapshot([]));
      await root.plugin(CuebankCredentials, {path: credentialPath});
      await root.plugin(attachments.LocalAttachmentStore, {dshHome: directory});
      await root.plugin(llm.LlmRuntime);
      let providers = await readProviders(filename);
      let profiles = Object.fromEntries(providers.map(provider => [provider.id, toAdapterProfile(provider)]));
      let adapterCtx;
      await root.plugin({
        name: 'cuebank-expert-adapter',
        inject: adapter.inject,
        apply(ctx) {
          adapterCtx = ctx;
          adapter.apply(ctx, {providers: {get: () => profiles}});
        },
      });
      if (!adapterCtx || !root.credentials || !root.attachments || !root.llm) throw new Error('Incomplete Cuebank DSH composition');
      const refresh = next => {
        if (JSON.stringify(providers) === JSON.stringify(next)) return providers;
        // The adapter memoizes profiles by identity and refreshes its native
        // route registrations when the composition emits a volatile update.
        profiles = Object.fromEntries(next.map(provider => [provider.id, toAdapterProfile(provider)]));
        adapterCtx.emit('loader/volatile-update', [['providers']]);
        providers = next;
        return providers;
      };
      const credentialsStore = root.credentials;
      const localLlm = root.llm;
      const localAttachments = root.attachments;
      const serviceView = {
        attachments: localAttachments,
        llm: {
          async resolveModelInfo(provider, model, signal) {
            signal?.throwIfAborted();
            await refreshFromDisk();
            const info=await localLlm.resolveModelInfo(provider, model, signal);
            const route=(await refreshFromDisk()).find(row=>row.id===provider);
            const audioProtocol=route?effectiveAudioProtocol(route.baseUrl,route.audioProtocol):undefined;
            return audioProtocol==='disabled'
              ?{...info,inputModalities:info.inputModalities?.filter(kind=>kind!=='audio'),audioProtocolDisabled:true,audioProtocol}:{...info,audioProtocol};
          },
          async *stream(options) {
            try {
              const current=await refreshFromDisk();
              if(options[EXPERT_AUDIO]) {
                const provider=current.find(row=>row.id===options.provider);
                if(!provider||effectiveAudioProtocol(provider.baseUrl,provider.audioProtocol)==='disabled'||!provider.models.some(model=>model.id===options.model&&model.inputModalities.includes('audio'))) {
                  throw Object.assign(new Error('Audio route not available'),{code:'UNSUPPORTED_CONTENT'});
                }
                const apiKey=provider.keyRef&&(await credentialsStore.resolve(provider.keyRef))?.value;
                if(!apiKey)throw Object.assign(new Error('Missing credential'),{code:'MISSING_CREDENTIAL'});
                yield* streamExpertAudio(options,{baseUrl:provider.baseUrl,apiKey,audioProtocol:effectiveAudioProtocol(provider.baseUrl,provider.audioProtocol),readImage:ref=>localAttachments.readImage(ref)});
                return;
              }
              for await (const chunk of localLlm.stream(options)) {
                if (chunk.type === 'finish' && chunk.reason.failure) {
                  yield {...chunk, reason: {...chunk.reason, failure: safeFailure(chunk.reason.failure, llm.LLM_FAILURE_CODES)}};
                } else yield chunk;
              }
            } catch (error) {
              const {code, message, ...details} = safeFailure(error?.failure ?? error, llm.LLM_FAILURE_CODES);
              throw new llm.LlmError(message, code, details);
            }
          },
        },
      };
      // Concurrent reads each read the current on-disk generation when they
      // reach the head of this queue, so late reads cannot republish old routes.
      let refreshTail = Promise.resolve();
      function refreshFromDisk() {
        const read = refreshTail.then(async () => refresh(await readProviders(filename)));
        refreshTail = read.catch(() => {});
        return read;
      }
      async function persist(next) {
        await atomic.writeFileAtomic(filename, JSON.stringify({version: 1, providers: next}), {mode: 0o600, dirMode: 0o700});
        await refreshFromDisk();
      }
      return {root, atomic, serviceView, refreshFromDisk, persist,
        describeKey: ref => credentialsStore.describeRecord(recordKey(ref)),
        async readKey(ref) { return (await credentialsStore.resolve(ref))?.value; },
        writeKey: (ref, key) => credentialsStore.modifyRecord(recordKey(ref), () => ({kind: 'api-key', key})),
        deleteKey: ref => credentialsStore.deleteRecord(recordKey(ref)),
      };
    } catch (error) {
      await root.fiber.dispose();
      throw error;
    }
  }

  async function ready() {
    if (closed) throw problem('EXPERT_MODELS_CLOSED', 'Cuebank 专家模型服务已关闭。', 503);
    lifetime ??= compose().catch(error => {
      lifetime = undefined;
      if (error.code === 'MODULE_NOT_FOUND' || error.code === 'ERR_MODULE_NOT_FOUND') {
        throw problem('EXPERT_MODELS_UNAVAILABLE', '缺少专家运行库。Codex 用户请在通用包解压目录运行 node install.mjs 并重启 Codex。DSH 用户请检查宿主运行库。', 503);
      }
      throw problem('EXPERT_MODELS_UNAVAILABLE', '无法加载 Cuebank 独立专家模型服务。请检查 DSH 运行时和 Cuebank 数据目录。', 503);
    });
    return lifetime;
  }

  function queueMutation(run) {
    if (closed) return Promise.reject(problem('EXPERT_MODELS_CLOSED', 'Cuebank 专家模型服务已关闭。', 503));
    const pending = ready();
    const result = mutations.then(async () => {
      const runtime = await pending;
      try {
        return await runtime.atomic.withFileLock(filename, () => run(runtime));
      } catch (error) {
        if (typeof error?.code === 'string' && /^[A-Z_]*EXPERT_/.test(error.code)) throw error;
        throw problem('EXPERT_MODEL_STORAGE', '无法保存 Cuebank 专家模型设置。', 503);
      }
    });
    // The caller already receives the rejection, including errors from ready().
    mutations = result.catch(() => {});
    return result;
  }

  async function view(runtime, {keyRef, ...data}) {
    const keyConfigured = Boolean(keyRef && (await runtime.describeKey(keyRef)).configured);
    return structuredClone({...data, type: TYPE, keyConfigured});
  }

  return {
    catalog() { return structuredClone(customModels.map(entry => ({...entry, type: TYPE}))); },
    async listProviders() {
      const runtime = await ready();
      const providers = await runtime.refreshFromDisk();
      return Promise.all(providers.map(provider => view(runtime, provider)));
    },
    async discoverModels(input) {
      if (!hasOnly(input, ['baseUrl', 'key', 'id']) ||
          (input.id !== undefined && !isProviderId(input.id))) {
        throw problem('INVALID_EXPERT_PROVIDER', '供应商配置无效。');
      }
      const baseUrl = normalizeEndpoint(input.baseUrl);
      let {key} = input;
      if (key === null) throw problem('INVALID_EXPERT_KEY', 'API Key 格式无效。');
      checkKey(key);
      if (closed) throw problem('EXPERT_MODELS_CLOSED', 'Cuebank 专家模型服务已关闭。', 503);
      if (key === undefined && input.id !== undefined) {
        const runtime = await ready();
        const stored = (await runtime.refreshFromDisk()).find(provider => provider.id === input.id);
        if (!stored) throw problem('EXPERT_PROVIDER_NOT_FOUND', '未找到此供应商。', 404);
        // Resolve the private credential only for the exact saved base URL,
        // including its scheme, port and deployment path.
        if (stored.baseUrl === baseUrl && stored.keyRef) {
          key = await runtime.readKey(stored.keyRef);
          checkKey(key);
        }
      }
      return fetchModelListing(baseUrl, key);
    },
    async testModel(input) {
      if (!hasOnly(input,['baseUrl','apiKey','id','model','audioProtocol']) || (input.id!==undefined&&!isProviderId(input.id)))
        throw problem('INVALID_EXPERT_PROVIDER','供应商配置无效。');
      const baseUrl=normalizeEndpoint(input.baseUrl), [model]=normalizeModels([input.model]);
      let key=input.apiKey;
      checkKey(key);
      if(key===undefined&&input.id!==undefined) {
        const runtime=await ready();
        const stored=(await runtime.refreshFromDisk()).find(row=>row.id===input.id);
        if(stored?.baseUrl===baseUrl&&stored.keyRef)key=await runtime.readKey(stored.keyRef);
        checkKey(key);
      }
      return testExpertModel({baseUrl,key,model,audioProtocol:effectiveAudioProtocol(baseUrl,input.audioProtocol)});
    },
    async saveProvider(input) {
      if (!hasOnly(input, ['id', 'newProviderId', 'label', 'baseUrl', 'models', 'apiKey', 'audioProtocol']) ||
          (input.id !== undefined && (!isProviderId(input.id) || input.newProviderId !== undefined))) {
        throw problem('INVALID_EXPERT_PROVIDER', '供应商配置无效。');
      }
      if (input.newProviderId !== undefined && !isCustomProviderId(input.newProviderId)) {
        throw problem('INVALID_EXPERT_PROVIDER_ID', '供应商 ID 须以小写字母或数字开头，可含小写字母、数字、短横线和下划线，长度为 1–64 个字符，且不能使用保留名称。');
      }
      const settings = normalizeProvider(input);
      const {apiKey} = input;
      const editing = input.id !== undefined;
      const id = input.id ?? input.newProviderId ?? `cuebank-${randomUUID()}`;
      checkKey(apiKey);
      return queueMutation(async runtime => {
        const providers = await runtime.refreshFromDisk();
        const existing = providers.find(provider => provider.id === id);
        if (editing && !existing) throw problem('EXPERT_PROVIDER_NOT_FOUND', '未找到此供应商。', 404);
        if (!editing && existing) throw problem('EXPERT_PROVIDER_ID_CONFLICT', '此供应商 ID 已存在，请使用其他 ID。', 409);
        if (existing?.keyRef && existing.baseUrl !== settings.baseUrl && apiKey === undefined) {
          throw problem('EXPERT_KEY_ENDPOINT_CHANGED', '更换基础地址时，请重新填写 API Key，或明确清除原密钥。');
        }
        // Credentials are immutable per configuration revision. No half-written
        // update can activate a new key against a previously configured endpoint.
        const oldRef = existing?.keyRef;
        const keyRef = apiKey === undefined ? oldRef
          : apiKey === null ? undefined : `CUEBANK_EXPERT_${randomUUID().replaceAll('-', '').toUpperCase()}`;
        const provider = {id, ...settings, ...(keyRef === undefined ? {} : {keyRef})};
        if (apiKey && keyRef !== oldRef) await runtime.writeKey(keyRef, apiKey);
        const next = existing ? providers.map(row => row.id === id ? provider : row) : [...providers, provider];
        try {
          await runtime.persist(next);
        } catch (error) {
          if (apiKey && keyRef !== oldRef) await runtime.deleteKey(keyRef).catch(() => {});
          throw error;
        }
        if (oldRef && oldRef !== keyRef) await runtime.deleteKey(oldRef);
        return view(runtime, provider);
      });
    },
    async deleteProvider(input) {
      if (!hasOnly(input, ['id']) || !isProviderId(input.id)) {
        throw problem('INVALID_EXPERT_PROVIDER', '供应商 ID 无效。');
      }
      const {id} = input;
      return queueMutation(async runtime => {
        const providers = await runtime.refreshFromDisk();
        const existing = providers.find(provider => provider.id === id);
        if (!existing) return {deleted: false};
        await runtime.persist(providers.filter(provider => provider !== existing));
        if (existing.keyRef) await runtime.deleteKey(existing.keyRef);
        return {deleted: true};
      });
    },
    async listModels() {
      const providers = await this.listProviders();
      return providers.filter(provider => provider.keyConfigured).flatMap(provider => provider.models.map(({id, ...model}) => ({
        provider: provider.id, model: id, providerLabel: provider.label, ...model,
      })));
    },
    async resolveModel(route, signal) {
      signal?.throwIfAborted();
      if (!isProviderId(route?.provider) || typeof route.model !== 'string' || !modelId.test(route.model)) {
        throw problem('UNKNOWN_EXPERT_MODEL', '所选咨询模型尚未在 Cuebank 中配置。', 404);
      }
      const runtime = await ready();
      const provider = (await runtime.refreshFromDisk()).find(row => row.id === route.provider);
      if (!provider?.models.some(model => model.id === route.model)) {
        throw problem('UNKNOWN_EXPERT_MODEL', '所选咨询模型尚未在 Cuebank 中配置。', 404);
      }
      if (!provider.keyRef || !(await runtime.describeKey(provider.keyRef)).configured) {
        throw problem('EXPERT_KEY_MISSING', '请先为此供应商设置 Cuebank API Key。', 400);
      }
      signal?.throwIfAborted();
      return runtime.serviceView.llm.resolveModelInfo(route.provider, route.model, signal);
    },
    async services() { return (await ready()).serviceView; },
    close() {
      if (closing) return closing;
      closed = true;
      closing = (async () => {
        await mutations;
        const runtime = await lifetime?.catch(() => undefined);
        await runtime?.root.fiber.dispose();
      })();
      return closing;
    },
  };
}
