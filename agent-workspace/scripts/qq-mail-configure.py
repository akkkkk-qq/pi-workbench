"""Configure QQ Mail credentials encrypted for the current Windows user (DPAPI)."""
import argparse, base64, ctypes, getpass, json, os, tempfile
from ctypes import wintypes
from datetime import datetime
from pathlib import Path

class Blob(ctypes.Structure):
    _fields_=[('cbData',wintypes.DWORD),('pbData',ctypes.POINTER(ctypes.c_byte))]

def protect(text):
    raw=text.encode('utf8');buf=ctypes.create_string_buffer(raw)
    source=Blob(len(raw),ctypes.cast(buf,ctypes.POINTER(ctypes.c_byte)));target=Blob()
    if not ctypes.windll.crypt32.CryptProtectData(ctypes.byref(source),'QQ Mail authorization',None,None,None,0,ctypes.byref(target)):
        raise ctypes.WinError()
    try: return base64.b64encode(ctypes.string_at(target.pbData,target.cbData)).decode()
    finally: ctypes.windll.kernel32.LocalFree(target.pbData)

def atomic(path,value):
    path.parent.mkdir(parents=True,exist_ok=True)
    fd,tmp=tempfile.mkstemp(prefix=path.name+'.',suffix='.tmp',dir=path.parent)
    try:
        with os.fdopen(fd,'w',encoding='utf8') as f:
            json.dump(value,f,ensure_ascii=False);f.flush();os.fsync(f.fileno())
        os.replace(tmp,path)
    finally:
        try: os.unlink(tmp)
        except FileNotFoundError: pass

def main():
    p=argparse.ArgumentParser();p.add_argument('--path',required=True);p.add_argument('--status',action='store_true');p.add_argument('--delete',action='store_true');a=p.parse_args();path=Path(a.path)
    if a.status:
        data=json.loads(path.read_text('utf8')) if path.exists() else {}
        print(json.dumps({'configured':bool(data.get('address') and data.get('protectedAuthCode')),'address':data.get('address'),'since':data.get('since'),'path':str(path)},ensure_ascii=False));return
    if a.delete:
        if path.exists(): path.unlink()
        print('QQ 邮箱本地凭据已删除。');return
    address=input('QQ 邮箱地址: ').strip()
    if not (address.lower().endswith('@qq.com') or address.lower().endswith('@foxmail.com')): raise ValueError('仅支持 qq.com / foxmail.com')
    since=input('首次同步起始时间（如 2026-09-13T10:00:00+08:00）: ').strip();datetime.fromisoformat(since)
    secret=getpass.getpass('QQ 邮箱 IMAP 授权码（输入不显示）: ').strip()
    if not secret: raise ValueError('授权码不能为空')
    atomic(path,{'version':1,'address':address,'since':since,'protectedAuthCode':protect(secret)})
    print(f'配置已用 Windows DPAPI 加密保存：{path}')
if __name__=='__main__': main()
