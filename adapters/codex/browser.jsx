import React from 'react';
import {createRoot} from 'react-dom/client';

window.__ModuleLoader__={
  load({factory}) {
    const client=factory(name=>{
      if(name==='react')return React;
      throw Error('Unknown dependency '+name);
    });
    let dictionary;
    const translate=(key,args={})=>(dictionary[key]??key).replace(/\{(\w+)\}/g,(token,k)=>args[k]??token);
    const lang=new URLSearchParams(location.search).get('lang')==='en'?'en':'zh';
    document.documentElement.lang=lang;
    client.apply({
      effect:fn=>fn(),
      locale:{
        register(_id,messages){dictionary=messages[lang];},
        bind:()=>translate,
      },
      slots:{
        inject(name,fn){if(name==='main')fn();},
        register({name},View){
          if(name==='main')createRoot(document.getElementById('root')).render(<View t={translate}/>);
        },
      }
    });
  }
};
require('../../src/client.js');
