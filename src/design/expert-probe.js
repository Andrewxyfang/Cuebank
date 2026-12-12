import {randomInt} from 'node:crypto';
import {deflateSync} from 'node:zlib';
import {EXPERT_AUDIO,requestExpertCompletion,streamExpertAudio} from './expert-media.js';

function png(color) {
  const chunk=(type,data)=>{
    const payload=Buffer.concat([Buffer.from(type),data]);
    let crc=0xffffffff;
    for(const b of payload){crc^=b;for(let i=0;i<8;i++)crc=(crc>>>1)^((crc&1)?0xedb88320:0);}
    const size=Buffer.alloc(4),sum=Buffer.alloc(4);size.writeUInt32BE(data.length);sum.writeUInt32BE((crc^0xffffffff)>>>0);
    return Buffer.concat([size,payload,sum]);
  };
  const dim=64,header=Buffer.alloc(13),rows=Buffer.alloc(dim*(1+dim*3));
  header.writeUInt32BE(dim);header.writeUInt32BE(dim,4);header[8]=8;header[9]=2;
  for(let y=0;y<dim;y++)for(let x=0;x<dim;x++)rows.set(color,y*(1+dim*3)+1+x*3);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),chunk('IDAT',deflateSync(rows)),chunk('IEND',Buffer.alloc(0))]);
}

function wav(count) {
  const rate=16000,frames=rate*(count+1),out=Buffer.alloc(44+frames*2);
  out.write('RIFF');out.writeUInt32LE(out.length-8,4);out.write('WAVEfmt ',8);out.writeUInt32LE(16,16);
  out.writeUInt16LE(1,20);out.writeUInt16LE(1,22);out.writeUInt32LE(rate,24);out.writeUInt32LE(rate*2,28);
  out.writeUInt16LE(2,32);out.writeUInt16LE(16,34);out.write('data',36);out.writeUInt32LE(frames*2,40);
  for(let n=0;n<count;n++)for(let i=0;i<rate/3;i++){
    const envelope=Math.min(1,i/200,(Math.floor(rate/3)-i)/200);
    out.writeInt16LE(Math.round(16000*envelope*Math.sin(2*Math.PI*700*i/rate)),44+2*(rate/2+n*rate+i));
  }
  return out;
}

function cases() {
  const colors=[['red',[230,15,25]],['blue',[15,25,230]],['yellow',[235,220,15]]];
  const [name,rgb]=colors[randomInt(colors.length)];
  const count=randomInt(2,5),token=`cuebank-${randomInt(100000,999999)}`;
  return {
    text:{answer:token,content:`Reply with exactly this code: ${token}`},
    image:{answer:name,content:[{type:'text',text:'Identify the dominant color of this image. Reply only red, blue, or yellow.'},{type:'image_url',image_url:{url:`data:image/png;base64,${png(rgb).toString('base64')}`}}]},
    audio:{answer:String(count),audio:{bytes:wav(count),format:'wav'},content:'Count the separate beeps in this audio clip. Reply with only the number.'},
  };
}

const result=(status,message)=>({status,message});
const verdict=(text,answer)=>typeof text==='string'&&text.trim().toLowerCase().replace(/^[`"']+|[`"'.。]+$/g,'')===answer
  ?result('passed','模型正确识别测试内容。'):result('failed','请求已返回，但模型未正确识别测试内容。');
async function probe(baseUrl,key,model,test,audioProtocol) {
  const signal=AbortSignal.timeout(30000);
  try {
    if(test.audio) {
      const messageId='probe-audio';
      let text='';
      for await(const event of streamExpertAudio({model,signal,messages:[{id:messageId,role:'user',content:[{type:'text',text:test.content}]}],[EXPERT_AUDIO]:{messageId,attachments:[test.audio]}},{baseUrl,apiKey:key,audioProtocol})) {
        if(event.type==='text-delta')text+=event.text;
      }
      return verdict(text,test.answer);
    }
    const response=await requestExpertCompletion({baseUrl,apiKey:key,model,signal,messages:[{role:'user',content:test.content}]});
    try {
      const {status}=response;
      if(status>=300&&status<400)return result('failed','端点返回重定向，请填写实际 API 基础地址。');
      if(status===401||status===403)return result('failed','鉴权失败或密钥未获模型访问权限。');
      if(status===429)return result('failed','供应商限流或额度不足。');
      if(!response.ok)return result('failed',`供应商拒绝或未能处理该输入（HTTP ${status}）。`);
      const reader=response.body?.getReader();
      if(!reader)return result('failed','响应无正文。');
      let size=0;const chunks=[];
      try {
        for(;;){const {done,value}=await reader.read();if(done)break;size+=value.length;
          if(size>1024*1024)return result('failed','响应超出测试读取上限。');chunks.push(Buffer.from(value));}
      } finally {void reader.cancel().catch(()=>{});reader.releaseLock();}
      let content;
      try {content=JSON.parse(Buffer.concat(chunks).toString('utf8'))?.choices?.[0]?.message?.content;}
      catch {return result('failed','供应商没有返回可读取的 Chat Completions 响应。');}
      const text=Array.isArray(content)?content.filter(p=>p?.type==='text').map(p=>p.text).join(''):content;
      return verdict(text,test.answer);
    } finally {if(!response.bodyUsed)void response.body?.cancel().catch(()=>{});}
  } catch(error) {const status=error.status;return result('failed',signal.aborted?'测试超时。':status===401||status===403?'鉴权失败或密钥未获模型访问权限。':status===429?'供应商限流或额度不足。':status?('供应商拒绝或未能处理该输入（HTTP '+status+'）。'):error.code==='STREAM_CLOSED'||error.code==='EMPTY_RESPONSE'?'供应商未返回可用的流式文本。':'无法连接供应商或读取响应。');}
}

export async function testExpertModel({baseUrl,key,model,audioProtocol='openai'}) {
  const samples=cases();
  return {results:Object.fromEntries(await Promise.all(Object.entries(samples).map(async ([kind,test])=>[kind,
    !model.inputModalities.includes(kind)?result('disabled','未启用此输入。'):!key?result('failed','请填写此地址使用的 API Key。'):kind==='audio'&&audioProtocol==='disabled'?result('disabled','供应商已禁用音频协议。'):await probe(baseUrl,key,model.id,test,audioProtocol),
  ])))};
}
