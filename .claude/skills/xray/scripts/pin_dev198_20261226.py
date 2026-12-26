"""生成 dev198 的固定模型路由。只在受限目录处理已核对的配置。"""
from pathlib import Path
import json
import hashlib
import sys

BASE = '1724a4b4b6a6d09449af32d6752f1ad21d93302f9698edddc280709ed6f7658d'
GROK = ('cli-chat-proxy.grok.com', 'grok.com', 'api.x.ai', 'auth.x.ai', 'x.ai')


def pin(raw):
    if hashlib.sha256(raw).hexdigest() != BASE:
        raise ValueError('旧版本不符，请重新核对差异')
    config = json.loads(raw)
    routing = config['routing']
    main, model = routing['balancers']
    direct, rule, default = routing['rules']
    if rule['balancerTag'] != model['tag'] or model['selector'] != ['cf-dmit']:
        raise ValueError('模型组不符')
    del rule['balancerTag']
    rule['outboundTag'] = model['selector'][0]
    rule['domain'].extend('full:' + host for host in GROK)
    routing['balancers'] = [main]
    config['burstObservatory']['subjectSelector'] = list(main['selector'])
    return (json.dumps(config, ensure_ascii=False, indent=2) + '\n').encode()


if __name__ == '__main__':
    if len(sys.argv) != 3:
        sys.exit('用法：python3 pin.py 私有原件 新文件')
    output = pin(Path(sys.argv[1]).read_bytes())
    import os
    os.umask(0o077)
    with open(sys.argv[2], 'xb') as f:
        f.write(output)
    print(hashlib.sha256(output).hexdigest())
