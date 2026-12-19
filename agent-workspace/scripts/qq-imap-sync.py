"""Read-only QQ Mail IMAP sync to atomic JSON files. Standard library only."""
import argparse, base64, ctypes, email, hashlib, imaplib, json, os, re, ssl, sys, tempfile
from ctypes import wintypes
from datetime import datetime, timezone
from email.header import decode_header, make_header
from email.policy import default
from email.utils import getaddresses
from html.parser import HTMLParser
from pathlib import Path

def safe_header(value):
    try: return str(make_header(decode_header(value or '')))
    except Exception: return str(value or '')

class TextExtractor(HTMLParser):
    def __init__(self): super().__init__();self.parts=[]
    def handle_data(self,data): self.parts.append(data)

def mail_content(msg):
    parts=[]
    html=[]
    attachments=[]
    for part in msg.walk() if msg.is_multipart() else [msg]:
        disposition=part.get_content_disposition()
        if disposition == 'attachment' or part.get_filename():
            payload=part.get_payload(decode=True) or b''
            attachments.append({'name':safe_header(part.get_filename()) or 'unnamed','contentType':part.get_content_type(),
                                'size':len(payload),'contentId':str(part.get('content-id') or '')})
            continue
        try:
            if part.get_content_type() == 'text/plain': parts.append(part.get_content())
            elif part.get_content_type() == 'text/html': html.append(part.get_content())
        except Exception: pass
    html_raw='\n'.join(html).replace('\x00','')[:1_000_000]
    if not parts and html_raw:
        parser=TextExtractor();parser.feed(html_raw);parts=[' '.join(parser.parts)]
    text='\n\n'.join(parts).replace('\x00','')[:1_000_000]
    return text,html_raw,attachments

def addresses(msg,name):
    return [address for _,address in getaddresses(msg.get_all(name,[])) if address]

def oldest_uids(raw,limit):
    return (raw or b'').split()[:limit]

def load(path, fallback):
    try: return json.loads(path.read_text('utf8'))
    except FileNotFoundError: return fallback

def atomic_json(path, value):
    path.parent.mkdir(parents=True,exist_ok=True)
    fd,tmp=tempfile.mkstemp(prefix=path.name+'.',suffix='.tmp',dir=path.parent)
    try:
        with os.fdopen(fd,'w',encoding='utf8') as f:
            json.dump(value,f,ensure_ascii=False);f.flush();os.fsync(f.fileno())
        os.replace(tmp,path)
    finally:
        try: os.unlink(tmp)
        except FileNotFoundError: pass

class Blob(ctypes.Structure):
    _fields_=[('cbData',wintypes.DWORD),('pbData',ctypes.POINTER(ctypes.c_byte))]

def unprotect(encoded):
    raw=base64.b64decode(encoded,validate=True);buf=ctypes.create_string_buffer(raw)
    source=Blob(len(raw),ctypes.cast(buf,ctypes.POINTER(ctypes.c_byte)));target=Blob()
    if not ctypes.windll.crypt32.CryptUnprotectData(ctypes.byref(source),None,None,None,None,0,ctypes.byref(target)):
        raise ctypes.WinError()
    try: return ctypes.string_at(target.pbData,target.cbData).decode('utf8')
    finally: ctypes.windll.kernel32.LocalFree(target.pbData)

def main(a):
    credentials=load(Path(a.credential),{}) if a.credential else {}
    address=a.email or credentials.get('address')
    password=os.environ.get('QQ_MAIL_AUTH_CODE') or (unprotect(credentials['protectedAuthCode']) if credentials.get('protectedAuthCode') else None)
    a.since=a.since or credentials.get('since')
    if not password: raise ValueError('未找到 QQ 邮箱授权码；运行 qq-mail-configure.py')
    if not address or not re.fullmatch(r'[^\s@]+@(?:qq|foxmail)\.com',address,re.I): raise ValueError('只接受 qq.com 或 foxmail.com 邮箱')
    state=load(Path(a.state),{})
    if not state and not a.since: raise ValueError('首次同步必须设置 --since，例如 2026-09-13T10:00:00+08:00')
    since=datetime.fromisoformat(a.since).astimezone(timezone.utc) if a.since else None
    box=imaplib.IMAP4_SSL('imap.qq.com',993,ssl_context=ssl.create_default_context(),timeout=30)
    try:
        box.login(address,password)
        status,data=box.select('INBOX',readonly=True)
        if status!='OK': raise RuntimeError('无法以只读方式打开 INBOX')
        uidvalidity=(box.response('UIDVALIDITY')[1] or [b''])[0].decode()
        last=int(state.get('lastUid',0)) if state.get('uidValidity')==uidvalidity else 0
        status,data=box.uid('search',None,f'UID {last+1}:*')
        if status!='OK': raise RuntimeError('IMAP UID 搜索失败')
        imported=0;max_uid=last
        # Oldest-first batching is essential: advancing over the newest N would permanently
        # skip an older backlog when more than --limit messages accumulated while Pi was down.
        for raw_uid in oldest_uids(data[0],a.limit):
            uid=int(raw_uid)
            status,items=box.uid('fetch',str(uid),'(RFC822)')
            if status!='OK': raise RuntimeError(f'邮件 UID {uid} 获取失败')
            raw=next((x[1] for x in items if isinstance(x,tuple)),None)
            if not raw: raise RuntimeError(f'邮件 UID {uid} 正文缺失')
            msg=email.message_from_bytes(raw,policy=default)
            dt=msg.get('date').datetime if msg.get('date') else None
            dt=(dt if dt and dt.tzinfo else dt.replace(tzinfo=timezone.utc) if dt else datetime.now(timezone.utc)).astimezone(timezone.utc)
            if since and dt < since:
                max_uid=uid;continue
            message_id=(msg.get('message-id') or f'qq-uid:{uidvalidity}:{uid}').strip()
            text,html,attachments=mail_content(msg)
            record={'mailbox':address,'messageId':message_id,'from':safe_header(msg.get('from')),
              'to':addresses(msg,'to'),'cc':addresses(msg,'cc'),'subject':safe_header(msg.get('subject')),
              'date':dt.isoformat(),'text':text,'html':html,'inReplyTo':str(msg.get('in-reply-to') or '').strip() or None,
              'references':str(msg.get('references') or '').split(),'attachments':attachments}
            name=hashlib.sha256(f'{address}\0{message_id}'.encode()).hexdigest()+'.json'
            atomic_json(Path(a.inbox)/name,record);imported+=1;max_uid=uid
        atomic_json(Path(a.state),{'uidValidity':uidvalidity,'lastUid':max_uid,'updatedAt':datetime.now(timezone.utc).isoformat()})
        return {'ok':True,'imported':imported,'lastUid':max_uid}
    finally:
        try: box.logout()
        except Exception: pass

if __name__=='__main__':
    sys.stdout.reconfigure(encoding='utf8')
    p=argparse.ArgumentParser();p.add_argument('--email');p.add_argument('--credential');p.add_argument('--inbox',required=True);p.add_argument('--state',required=True)
    p.add_argument('--since');p.add_argument('--limit',type=int,default=100)
    try: result=main(p.parse_args())
    except Exception as e: result={'ok':False,'error':f'{type(e).__name__}: {e}'}
    print(json.dumps(result,ensure_ascii=False));raise SystemExit(0 if result['ok'] else 1)
