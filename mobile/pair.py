#!/usr/bin/env python3
"""Explicit, one-device, private reader Tailcat pairing. No network configuration changes."""
import argparse, pathlib, os, re, subprocess, json, time, select, urllib.request, signal, sys, stat, threading
BASE=pathlib.Path(__file__).resolve().parent
import shutil
BIN=shutil.which("tailcat") or "tailcat"
STATE=pathlib.Path.home()/'.local/share/paperreader-public-pair'
KEY=STATE/'server.private.json'
ADDR=STATE/'pair-address'
PEER=STATE/'approved-public-key'
PUP=re.compile(r'nodekey:[0-9a-f]{64}\Z')
REG=re.compile(r'tc[A-Za-z0-9_-]{60,3000}\Z')
def fail(s):raise SystemExit(s)
def secure_write(p,v):
    q=p.with_suffix('.tmp')
    fd=os.open(q,os.O_WRONLY|os.O_CREAT|os.O_TRUNC|os.O_NOFOLLOW,0o600)
    with os.fdopen(fd,'w') as f:f.write(v+'\n')
    os.replace(q,p)
def state_init():
    os.umask(0o077)
    STATE.mkdir(parents=True,exist_ok=True)
    if STATE.is_symlink() or STATE.stat().st_uid!=os.getuid():fail('Unsafe state directory')
    STATE.chmod(0o700)
def read_value(p,pattern):
    if not p.is_file() or p.is_symlink():fail('Missing paired state')
    s=p.read_text().strip()
    if not pattern.fullmatch(s):fail('Invalid paired state')
    return s
def approve(pub):
    if not PUP.fullmatch(pub):fail('Provide only the valid phone public nodekey')
    state_init()
    if PEER.exists() and read_value(PEER,PUP)!=pub:fail('A different device is already approved. Explicitly revoke it before changing.')
    if not KEY.exists():
        p=subprocess.run([str(BIN),'genkey','--key='+str(KEY),'--fixed-region'],text=True,capture_output=True,timeout=60)
        addr=p.stdout.strip()
        if p.returncode or not REG.fullmatch(addr) or not KEY.is_file():fail('Key generation failed; secret output suppressed')
        KEY.chmod(0o600);secure_write(ADDR,addr)
    else:
        read_value(ADDR,REG)
    secure_write(PEER,pub)
    print('Approved one public device identity; No service started.')
def check_sample():
    # Scope remains one loopback service and an explicitly approved device.
    # Public HTML marker is now mode-independent; verify authentication actually denies private data.
    opener=urllib.request.build_opener(urllib.request.ProxyHandler({}))
    base='http://127.0.0.1:8787'
    r=urllib.request.Request(base+'/',headers={'Host':'127.0.0.1:8787'})
    with opener.open(r,timeout=4) as resp:
        data=resp.read(4096)
        if resp.status!=200 or b'id="reader-eyebrow"' not in data:fail('Local private reader not available')
    binds=subprocess.run(['ss','-Hln','-t','sport = :8787'],capture_output=True,text=True,check=True,timeout=4).stdout.splitlines()
    if len(binds)!=1 or '127.0.0.1:8787' not in binds[0].split():fail('Reader must remain loopback-only')
    try:
        with opener.open(base+'/api/state',timeout=4):fail('Private reader authentication unexpectedly absent')
    except urllib.error.HTTPError as e:
        if e.code!=401:fail('Private reader access check failed')
    if stat.S_IMODE(PEER.stat().st_mode)&0o077 or PEER.is_symlink():fail('Unsafe approved device state')
def run():
    state_init();addr=read_value(ADDR,REG);pub=read_value(PEER,PUP)
    if not KEY.is_file() or KEY.is_symlink() or stat.S_IMODE(KEY.stat().st_mode)&0o077:fail('Unsafe private key permissions')
    check_sample()
    # stdout emits secret address: never forward it to journal.
    p=subprocess.Popen([str(BIN),'serve','--key='+str(KEY),'--allow='+pub,'--json','--log','8787'],stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
    # Record only coarse diagnostics, without addresses, keys, IPs or content.
    def safe_events():
        for line in p.stderr:
            if '[peer] allowed ' in line:
                print('Approved mobile device handshake seen.',flush=True)
            elif '[peer] refused ' in line:
                print('Unapproved device handshake refused.',flush=True)
            elif '[conn] open ' in line and 'proto=tcp port=8787 ' in line:
                print('Approved reader connection opened.',flush=True)
            elif '[conn] refused ' in line:
                print('Non-reader connection rejected.',flush=True)
    threading.Thread(target=safe_events,daemon=True).start()
    def stop(*_):
        p.terminate()
    signal.signal(signal.SIGTERM,stop);signal.signal(signal.SIGINT,stop)
    try:
        ready,_,_=select.select([p.stdout],[],[],45)
        if not ready:fail('Tailcat startup timeout')
        try: found=json.loads(p.stdout.readline()).get('listenAddr')
        except (ValueError,AttributeError):fail('Tailcat startup failed')
        if found!=addr:fail('Pair address changed; refusing to run')
        print('PaperReader mobile tunnel ready; one approved peer and only TCP 8787.',flush=True)
        return p.wait()
    finally:
        if p.poll() is None:
            p.terminate()
            try:p.wait(timeout=4)
            except subprocess.TimeoutExpired:p.kill();p.wait()
if __name__=="__main__":
    a=argparse.ArgumentParser();s=a.add_subparsers(dest="cmd",required=True)
    p=s.add_parser("approve");p.add_argument("phone_public_key")
    s.add_parser("run")
    args=a.parse_args()
    if args.cmd=="approve":approve(args.phone_public_key)
    elif args.cmd=="run":run()
