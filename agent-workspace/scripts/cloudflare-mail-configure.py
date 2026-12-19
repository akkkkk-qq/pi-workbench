"""Store gateway credentials with current-user Windows DPAPI; never print secrets."""
import argparse
import getpass
import importlib.util
import json
from pathlib import Path
from urllib.parse import urlsplit

spec = importlib.util.spec_from_file_location('qq_config', Path(__file__).with_name('qq-mail-configure.py'))
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--path', required=True, type=Path)
    parser.add_argument('--status', action='store_true')
    args = parser.parse_args()
    if args.status:
        data = json.loads(args.path.read_text('utf-8')) if args.path.exists() else {}
        print(json.dumps({'configured': bool(data.get('protectedConfig')), 'version': data.get('version')}))
        return
    url = input('Gateway HTTPS origin (https://mail-gateway.example.com): ').strip().rstrip('/')
    parsed = urlsplit(url)
    if parsed.scheme != 'https' or not parsed.hostname or parsed.path or parsed.query or parsed.fragment or parsed.username or parsed.password:
        raise ValueError('HTTPS origin required')
    mailbox = input('Agent mailbox: ').strip().lower()
    client = input('Gateway client ID: ').strip()
    bearer = getpass.getpass('Gateway client credential (hidden): ').strip()
    access_id = getpass.getpass('Cloudflare Access client ID (hidden): ').strip()
    access_secret = getpass.getpass('Cloudflare Access client secret (hidden): ').strip()
    if len(bearer.encode()) < 32 or not all([mailbox, client, access_id, access_secret]):
        raise ValueError('Missing or short credentials')
    payload = {'url': url, 'mailbox': mailbox, 'clientId': client, 'bearer': bearer, 'accessId': access_id, 'accessSecret': access_secret}
    helper.atomic(args.path, {'version': 1, 'protectedConfig': helper.protect(json.dumps(payload))})
    print('Gateway credentials saved with current-user Windows DPAPI.')

if __name__ == '__main__':
    main()
