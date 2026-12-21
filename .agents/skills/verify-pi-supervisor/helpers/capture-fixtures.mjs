import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {basename,resolve,relative,isAbsolute,join} from 'node:path';

const scratch=process.env.WORK_PI_VERIFY_SCRATCH,evidence=process.env.WORK_PI_VERIFY_EVIDENCE;
const original=fs.rmSync;
// 现有测试会删除临时数据库；删除前保留已关闭的合成夹具，证据不进入清理范围。
if(scratch&&evidence) {
  fs.rmSync=function(path,options) {
    const full=resolve(String(path)),offset=relative(scratch,full);
    if(offset&&!offset.startsWith('..')&&!isAbsolute(offset)&&/^crash-/.test(basename(full))&&fs.existsSync(full)&&fs.lstatSync(full).isDirectory()) {
      fs.mkdirSync(join(evidence,'fixtures'),{recursive:true});
      fs.cpSync(full,join(evidence,'fixtures',basename(full)),{recursive:true,errorOnExist:false,dereference:false});
    }
    return original(path,options);
  };
  syncBuiltinESMExports();
}
