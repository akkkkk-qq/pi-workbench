import {readFileSync, mkdtempSync, rmSync, realpathSync} from 'node:fs';
import {join, dirname, resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import {createConnection} from 'node:net';

// 独立检查命令、官方技能与有限 Worker 工具环境；不打开网页或启动模型请求。
const [packageRoot, agentDir]=process.argv.slice(2);
const checks=[];
const temporary=mkdtempSync(join(tmpdir(),'work-pi-ego-check-'));
async function check(id, body) {
  try {checks.push({id,status:'ok',...await body()});}
  catch {checks.push({id,status:'fail',detail:'Check failed; configuration and provider errors omitted.'});}
}
try {
  // 与实际 Pi 一样接受 JSONC 注释及 UTF-8 BOM，不重写用户配置。
  const {stripJsonComments}=await import(pathToFileURL(join(packageRoot,'dist/utils/json.js')));
  const readJson=path=>JSON.parse(stripJsonComments(readFileSync(path,'utf8').replace(/^\uFEFF/,'')));
  const settings=readJson(join(agentDir,'settings.json'));
  const {SettingsManager}=await import(pathToFileURL(join(packageRoot,'dist/core/settings-manager.js')));
  const {DefaultResourceLoader}=await import(pathToFileURL(join(packageRoot,'dist/core/resource-loader.js')));
  const {createBashTool}=await import(pathToFileURL(join(packageRoot,'dist/core/tools/bash.js')));
  await check('official-skill',async()=>{
    // 保留显式技能配置；关闭包加载及扩展，避免启动 Telegram、恢复或其他后台服务。
    const loader=new DefaultResourceLoader({cwd:temporary,agentDir:temporary,
      settingsManager:SettingsManager.inMemory({skills:settings.skills??[],packages:[]}),
      noExtensions:true,noPromptTemplates:true,noThemes:true});
    await loader.reload();
    const skills=loader.getSkills().skills.filter(skill=>skill.name==='ego-browser');
    if(skills.length!==1)throw Error('Expected exactly one official skill');
    return {path:skills[0].filePath,count:skills.length,scope:'global and explicitly configured skills; package discovery disabled'};
  });
  const bash=createBashTool(temporary,{shellPath:settings.shellPath,exposeSessionEnvironment:false});
  await check('pi-shell-command',async()=>{
    const reply=await bash.execute('ego-readiness-command',{command:'command -v ego-browser',timeout:10});
    const path=reply.content.filter(c=>c.type==='text').map(c=>c.text).join('\n').trim();
    if(!path)throw Error('Missing command');
    return {path};
  });
  await check('current-guide',async()=>{
    const reply=await bash.execute('ego-readiness-guide',{command:'ego-browser skill',timeout:15});
    const output=reply.content.filter(c=>c.type==='text').map(c=>c.text).join('\n');
    const marker=output.match(/\[ego-browser:skill\] end of guide[^\r\n]*/)?.[0];
    if(!marker)throw Error('Incomplete guide');
    return {marker};
  });
  const config=readJson(join(agentDir,'models.json'));
  const provider=config.providers?.[settings.defaultProvider];
  const model=provider?.models?.find(model=>model.id===settings.defaultModel);
  checks.push({id:'configured-model',status:model?'ok':'warn',provider:settings.defaultProvider,
    model:settings.defaultModel,declaresImage:model?.input?.includes('image')??false,
    detail:'Configuration only; does not prove native image review.'});
  if(provider?.baseUrl)await check('local-model-listener',async()=>{
    const url=new URL(provider.baseUrl);
    if(!['127.0.0.1','localhost','[::1]'].includes(url.hostname))return {status:'warn',detail:'Remote endpoint not probed.'};
    const port=Number(url.port)||(url.protocol==='https:'?443:80);
    const reachable=await new Promise(resolve=>{
      const socket=createConnection({host:url.hostname.replace(/^\[|\]$/g,''),port});
      const done=value=>{socket.destroy();resolve(value);};
      socket.setTimeout(1500);socket.once('connect',()=>done(true));
      socket.once('error',()=>done(false));socket.once('timeout',()=>done(false));
    });
    return {status:reachable?'ok':'warn',host:url.hostname,port,
      detail:reachable?'TCP listener present; authentication and inference untested.':'No local model listener; restore the configured model application before testing inference.'};
  });
} catch {
  checks.push({id:'configuration',status:'fail',detail:'Cannot load runtime or configuration; contents omitted.'});
} finally {
  // 仅清理本次创建并确认位于系统临时目录内的检查目录。
  if(dirname(realpathSync(temporary))===realpathSync(tmpdir())&&resolve(temporary)!==resolve(tmpdir()))rmSync(temporary,{recursive:true,force:true});
}
const browserChecks=checks.filter(c=>['official-skill','pi-shell-command','current-guide','configuration'].includes(c.id));
const browserReady=browserChecks.length>=3&&browserChecks.every(c=>c.status==='ok');
console.log(JSON.stringify({browserReady,nativeImageReview:'not_tested',checks},null,2));
if(!browserReady)process.exitCode=1;
