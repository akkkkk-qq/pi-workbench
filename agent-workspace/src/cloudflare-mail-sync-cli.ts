import { parseArgs } from 'node:util';
import { spawnSync } from 'node:child_process';
import { resolve, join } from 'node:path';
import { CloudflareMailPuller, httpsRequester, PullError, type PullConfig } from './cloudflare-mail-sync.ts';

// Independent Windows process: no gateway credentials are injected into Pi tools.
async function main() {
  const {values}=parseArgs({options:{credential:{type:'string'},state:{type:'string'},inbox:{type:'string'},db:{type:'string'},python:{type:'string'},watch:{type:'boolean',default:false}}});
  for(const key of ['credential','state','inbox','db'] as const) if(!values[key]) throw new PullError('EXPLICIT_PATHS_REQUIRED');
  // 未显式指定时沿用本地解释器约定，并允许环境变量覆盖（CI 或自装 Python 的机器）。
  const python=values.python||process.env.PI_SEARCH_PYTHON||'C:/Program Files/Python312/python.exe';
  const script=`import importlib.util,json,sys\nfrom pathlib import Path\ns=importlib.util.spec_from_file_location('qq',sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m)\nd=json.loads(Path(sys.argv[2]).read_text('utf-8-sig'))\nassert d['version']==1\nsys.stdout.write(m.unprotect(d['protectedConfig']))`;
  const decoded=spawnSync(python,['-c',script,join(import.meta.dirname,'..','scripts','qq-imap-sync.py'),resolve(values.credential!)],{encoding:'utf8',windowsHide:true,timeout:10_000,maxBuffer:65_536});
  if(decoded.status!==0) throw new PullError('CREDENTIAL_DECRYPT_FAILED');
  const config=JSON.parse(decoded.stdout) as PullConfig;
  const request=httpsRequester(config);
  const puller=new CloudflareMailPuller({stateDir:resolve(values.state!),inbox:resolve(values.inbox!),db:resolve(values.db!),
    mailbox:config.mailbox,clientId:config.clientId,url:config.url,request,python});
  let stop=false;process.on('SIGINT',()=>{stop=true;});process.on('SIGTERM',()=>{stop=true;});
  try {
    do {
      try { console.log(JSON.stringify(await puller.once())); }
      catch(error) { console.log(JSON.stringify({status:'needs_attention',error:error instanceof PullError?error.code:'SYNC_FAILED'}));process.exitCode=1;break; }
      if(values.watch && !stop) await new Promise<void>(done=>{
        const timer=setInterval(()=>{if(stop){clearInterval(timer);clearTimeout(deadline);done();}},200);
        const deadline=setTimeout(()=>{clearInterval(timer);done();},60_000);
      });
    } while(values.watch && !stop);
  } finally {puller.close();}
}
main().catch(error=>{console.error(JSON.stringify({status:'needs_attention',error:error instanceof PullError?error.code:'CONFIG_OR_LOCAL_FAILURE'}));process.exitCode=1;});
