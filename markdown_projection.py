import re

def markdown_reading(span):
    """Deterministic presentation-only projection; preserve source math and wording."""
    out=[]
    for line in span.splitlines():
        line=re.sub(r'^>\s*\*\*【中文[^】]+】\*\*[:：]?\s*','',line)
        line=re.sub(r'^>\s*','',line)
        line=re.sub(r'^#{1,6}\s+','',line)
        if re.fullmatch(r'\s*\|?[-: |]+\|\s*',line) and '---' in line:continue
        line=re.sub(r'!\[([^]]*)\]\([^)]*\)',r'\1',line)
        line=re.sub(r'\*\*(.+?)\*\*',r'\1',line)
        line=re.sub(r'(?<!\*)\*([^*]+)\*(?!\*)',r'\1',line)
        out.append(line.rstrip())
    return '\n'.join(out).strip()
