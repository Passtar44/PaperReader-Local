#!/usr/bin/env python3
"""Install verified upstream assets locally. No application or user data is sent."""
import argparse
import base64
import hashlib
import io
import json
import re
import tarfile
from pathlib import Path
from urllib.request import urlopen

ROOT=Path(__file__).resolve().parents[1]
KATEX_VERSION='0.19.4'
KATEX_SHA512='A6BFAST8DIJsneMOcyX59AYfUi7CMul1Mr37YVBLGtXNaSvhY0LBLZPffzlrLtWz2eAtV2DYrR6RkK1rvq2aXw=='
TAILCAT_SHA256='b89eaad9bf187c1e7b11617c274e7fc7c70050f186ee12f9631e379ceba1bbf1'
def members(blob):
    if len(blob)>48*1024*1024:raise ValueError('Archive too large')
    return tarfile.open(fileobj=io.BytesIO(blob),mode='r:gz')
def get(tar,name):
    m=tar.getmember(name)
    if not m.isfile() or not 0<m.size<32*1024*1024:raise ValueError('Invalid member: '+name)
    return tar.extractfile(m).read()
def put(path,content):path.parent.mkdir(parents=True,exist_ok=True);path.write_bytes(content)
def math_package(archive=None):
    if archive:data=archive.read_bytes()
    else:
        with urlopen('https://registry.npmjs.org/katex/-/katex-'+KATEX_VERSION+'.tgz',timeout=35) as f:data=f.read(48*1024*1024+1)
    if base64.b64encode(hashlib.sha512(data).digest()).decode()!=KATEX_SHA512:raise ValueError('KaTeX integrity mismatch')
    dest=ROOT/'static/vendor/katex'
    with members(data) as t:
        names=['katex.min.js','katex.min.css']+[x.removeprefix('package/dist/') for x in t.getnames() if re.fullmatch(r'package/dist/fonts/KaTeX_[A-Za-z0-9-]+\.woff2',x)]
        if len(names)<3:raise ValueError('KaTeX fonts missing')
        for name in names:put(dest/name,get(t,'package/dist/'+name))
        put(dest/'LICENSE',get(t,'package/LICENSE'))
    print('Local KaTeX assets ready.')
def android_package(archive):
    data=archive.read_bytes()
    if hashlib.sha256(data).hexdigest()!=TAILCAT_SHA256:raise ValueError('Expected the official v0.8.0 Android arm64 archive')
    main=ROOT/'android/app/src/main'
    with members(data) as t:
        exe=next(x for x in t.getnames() if Path(x).name=='tailcat' and t.getmember(x).isfile())
        lic=next(x for x in t.getnames() if Path(x).name=='LICENSE' and t.getmember(x).isfile())
        put(main/'jniLibs/arm64-v8a/libtailcat_exec.so',get(t,exe));put(main/'assets/TAILCAT-LICENSE.txt',get(t,lic))
    names=['index.html','app.css','app.js','vendor/katex/katex.min.js','vendor/katex/katex.min.css']
    names += [f.relative_to(ROOT/'static').as_posix() for f in (ROOT/'static/vendor/katex/fonts').glob('KaTeX_*.woff2') if re.fullmatch(r'KaTeX_[A-Za-z0-9-]+\.woff2',f.name)]
    hashes={}
    for name in sorted(names):
        content=(ROOT/'static'/name).read_bytes();put(main/'assets/reader'/name,content);hashes[name]=hashlib.sha256(content).hexdigest()
    put(main/'assets/reader/vendor/katex/LICENSE',(ROOT/'static/vendor/katex/LICENSE').read_bytes())
    put(main/'assets/reader/VERSION',hashlib.sha256(json.dumps(hashes,sort_keys=True,separators=(',',':')).encode()).hexdigest().encode())
    print('Android inputs ready. No keys, user data or APK were included.')
if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('--katex-archive',type=Path,help='Previously downloaded official npm tarball');p.add_argument('--android-tailcat',type=Path,help='Optional official Tailcat Android v0.8.0 arm64 tar.gz')
    a=p.parse_args();math_package(a.katex_archive)
    if a.android_tailcat:android_package(a.android_tailcat)
