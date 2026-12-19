"""Submit one authorized message to SMTP. Payload and password are inherited, never argv."""
import argparse, json, os, smtplib, ssl, sys, uuid
from email.message import EmailMessage

def main(args):
    password=os.environ.get('PI_AGENT_SMTP_PASSWORD')
    raw=os.environ.get('PI_AGENT_SMTP_PAYLOAD')
    if not password or not raw:
        raise ValueError('缺少 SMTP 密码或消息载荷')
    payload=json.loads(raw)
    message=EmailMessage()
    message['From']=payload['from']
    message['To']=', '.join(payload['to'])
    if payload.get('cc'):
        message['Cc']=', '.join(payload['cc'])
    message['Subject']=payload['subject']
    message['Message-ID']=payload['messageId']
    message.set_content(payload['text'])
    request_id=str(uuid.uuid4())
    context=ssl.create_default_context()
    if args.port == 465:
        client=smtplib.SMTP_SSL(args.host,args.port,context=context,timeout=30)
    else:
        client=smtplib.SMTP(args.host,args.port,timeout=30)
        client.ehlo();client.starttls(context=context);client.ehlo()
    try:
        client.login(args.user,password)
        refused=client.send_message(message)
        if refused:
            raise RuntimeError('部分收件人被拒绝: '+', '.join(refused.keys()))
    finally:
        try: client.quit()
        except Exception: pass
    return {'ok':True,'provider':f'smtp:{args.host}','messageId':payload['messageId'],'requestId':request_id}

if __name__=='__main__':
    sys.stdout.reconfigure(encoding='utf8')
    parser=argparse.ArgumentParser()
    parser.add_argument('--host',required=True);parser.add_argument('--port',type=int,required=True);parser.add_argument('--user',required=True)
    try:
        result=main(parser.parse_args())
    except Exception as error:
        result={'ok':False,'error':f'{type(error).__name__}: {error}'}
    print(json.dumps(result,ensure_ascii=False))
    raise SystemExit(0 if result['ok'] else 1)
