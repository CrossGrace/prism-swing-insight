"""Offline replay of independently attested public HTML. No URL or key I/O."""
import re
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import urlsplit

from ..store import decode, digest, token
from .bls_cpi import private, sha
from .core import Fault, check, stamp

LIMITS = {'source.html': 524288, 'receipt.json': 2048, 'witness.json': 2048,
          'document.json': 16384}


class Article(HTMLParser):
    """Narrow subset: one head article and a unique plain paragraph in the body."""

    def __init__(self):
        super().__init__(convert_charrefs=False)
        self.phase = 'start'
        self.ld = self.paragraph = False
        self.blocked = []
        self.articles, self.lines, self.urls, self.times = [], [], [], {}

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        self.paragraph = False
        if tag in ('template','noscript','nav','aside','footer','header','textarea','svg','table'):
            self.blocked.append(tag)
        if self.blocked:
            return
        if tag in ('script','link','meta'):
            check(len(a)==len(attrs),'HTML_STRUCTURE')
        if tag in ('head', 'body'):
            check(self.phase == ('start' if tag == 'head' else 'after_head'), 'HTML_STRUCTURE')
            self.phase = tag
        if tag == 'script' and (a.get('type') or '').lower() == 'application/ld+json':
            check(self.phase == 'head' and 'src' not in a, 'HTML_SCHEMA')
            self.ld = True
        if tag == 'link' and 'canonical' in (a.get('rel') or '').lower().split():
            check(self.phase=='head', 'HTML_URL')
            self.urls.append(a['href'])
        if tag == 'meta' and a.get('property') in ('article:published_time','article:modified_time'):
            check(a['property'] not in self.times, 'HTML_TIME')
            self.times[a['property']] = a['content']
        if tag == 'p' and self.phase == 'body' and self.get_starttag_text() == '<p>':
            self.paragraph = True

    def handle_endtag(self, tag):
        self.paragraph = False
        if self.blocked:
            if tag == self.blocked[-1]:
                self.blocked.pop()
            return
        if tag == 'script':
            self.ld = False
        if tag in ('head','body'):
            check(self.phase == tag, 'HTML_STRUCTURE')
            self.phase = 'after_' + tag

    def handle_data(self, text):
        if self.ld:
            obj = decode(text)
            check(obj.get('@context')=='https://schema.org', 'HTML_SCHEMA')
            self.articles.append(obj)
        if self.paragraph:
            self.lines.append((text,self.getpos()))

    def verify(self, raw, url, line):
        self.feed(raw.decode('utf-8'))
        self.close()
        check(self.phase=='after_body' and self.urls==[url] and len(self.articles)==1, 'HTML_URL')
        article, = self.articles
        check(article.get('@type') in ('Article','NewsArticle') and article.get('url')==url
              and '@graph' not in article, 'HTML_SCHEMA')
        if 'mainEntityOfPage' in article:
            entity = article['mainEntityOfPage']
            check(entity==url or isinstance(entity,dict) and entity.get('@id')==url,'HTML_URL')
        pub, mod = article['datePublished'], article['dateModified']
        for key, value in [('article:published_time',pub),('article:modified_time',mod)]:
            check(self.times.get(key,value)==value,'HTML_TIME')
        needle = b'<p>'+line.encode()+b'</p>'
        check(raw.count(needle)==1 and '\n' not in line,'HTML_SPAN')
        start = raw.index(needle)+3
        prefix = raw[:start].decode()
        pos = (prefix.count('\n')+1,len(prefix.rsplit('\n',1)[-1]))
        check([at for text,at in self.lines if text==line]==[pos], 'HTML_SPAN')
        return pub, mod, start


def timestamp(value):
    check(isinstance(value,str) and not value.endswith('-00:00'),'HTML_TIME')
    return stamp(value)


def load(store, req, spec):
    try:
        check(req['mode']=='backfill' and req['sources']==['macro']
              and set(spec)=={'directory','proof_id','pin'}, 'REPLAY_SCOPE')
        proof = token(spec['proof_id'])
        root = Path(spec['directory'])
        check(root.is_absolute() and not root.is_symlink(), 'PRIVATE_FILE')
        files = {k:private(root/k,n) for k,n in LIMITS.items()}
        hashes = {k:sha(b) for k,b in files.items()}
        pin = digest(hashes)
        rule = store.config.get('publisher_archives',{}).get(proof)
        check(rule and rule['pin']==pin==spec['pin'],'HTML_PIN')
        receipt, witness, doc = (decode(files[k+'.json']) for k in ('receipt','witness','document'))
        check(set(receipt)=={'url','status','received','sha256'} and receipt['status']==200
              and set(witness)=={'url','sha256','archived_at','archive_id','authority'}
              and witness['archive_id']==proof and witness['sha256']==receipt['sha256']==hashes['source.html'],
              'HTML_PROOF')
        url = receipt['url']
        check(url==rule['url']==doc['url']==witness['url'] and
              re.fullmatch(r'https://(?:[a-z0-9-]+\.)+[a-z]{2,}/[A-Za-z0-9_./-]+',url)
              and not {'.','..'}.intersection(url.split('/'))
              and rule['authority']==token(witness['authority'])
              and witness['authority'].lower()!=urlsplit(url).hostname,'HTML_URL')
        check(doc['profile']=='macro' and doc['scope']=='GLOBAL' and len(doc['facts'])==1
              and doc['facts'][0]['start']==0 and doc['facts'][0]['end']==len(doc['body'].encode()),
              'HTML_SPAN')
        pub, mod, start = Article().verify(files['source.html'],url,doc['body'])
        published, version, bound, seen = map(timestamp,(pub,mod,witness['archived_at'],receipt['received']))
        prior = next(s for s in reversed(store.cal.sessions) if s.date<req['target_date'])
        check(prior.close_at<published<=version<=bound<=req['cutoff_at']<seen<=store.clock()
              and timestamp(doc['published_at'])==version,'HTML_TIME')
        evidence = dict(receipt=receipt,witness=witness,hashes=hashes,datePublished=pub,
                        dateModified=mod,known_by=bound,byte_start=start)
        item = dict(url=url,revision=pin,proof_id=proof,published_at=version,version_verified=True,
                    publisher_archive=evidence,document=doc,document_sha=digest(doc))
        return [item],False,0,{k:b.decode() for k,b in files.items()},None,seen
    except Fault:
        raise
    except (ValueError,TypeError,KeyError,AttributeError,StopIteration,OSError,OverflowError,
            RecursionError,AssertionError) as exc:
        raise Fault('HTML_INVALID') from exc
