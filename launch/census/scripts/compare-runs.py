# Map every hand-classified location from the first census onto the rerun.
# A false positive should disappear; a real reference should stay.
import json, os, collections, sys

# Usage: python3 compare-runs.py <review.json> <rerun results dir>
W, R = sys.argv[1], sys.argv[2]
review = json.load(open(W))

found = {}
for f in os.listdir(R):
    d = json.load(open(os.path.join(R, f)))
    locs = set()
    for m in d.get('models') or []:
        for l in m['locations']:
            locs.add((l['file'], l['line']))
    found[d['name']] = (d.get('status'), locs)

def strip(repo, file):
    # review paths may carry a "<owner>__<repo>/" prefix
    pre = repo.replace('/', '__') + '/'
    return file[len(pre):] if file.startswith(pre) else file

out = collections.defaultdict(collections.Counter)
lost = []
missing_repo = set()
for section in ('fridayPass1', 'retired'):
    for x in review[section]:
        if x['repo'] not in found:
            missing_repo.add(x['repo']); continue
        status, locs = found[x['repo']]
        still = (strip(x['repo'], x['file']), x['line']) in locs
        cls = x['class']
        out[cls]['kept' if still else 'gone'] += 1
        fp = cls.startswith('false positive')
        if not still and not fp and not cls.startswith('hardcoded call or default, but Google'):
            lost.append((section, cls, x['repo'], x['file'], x['line'], x['modelId']))

for cls, c in sorted(out.items()):
    print(f"{c['kept']:4} kept {c['gone']:4} gone  {cls}")
print('repos not yet scanned:', len(missing_repo))
print('\nREAL-LOOKING REFERENCES NOW GONE:', len(lost))
for l in lost:
    print('  ', l)
