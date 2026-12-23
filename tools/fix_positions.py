"""Re-place boxes whose source position is a shared placeholder.

The source sometimes gives several different street addresses one identical
position. Look those addresses up in NYC Planning's free GeoSearch and write
the result back to 4-data.js. A box is left alone unless the match is certain.
"""
import collections, json, math, re, sys, time, urllib.parse, urllib.request

API = "https://geosearch.planninglabs.nyc/v2/search?"
PATH = sys.argv[1] if len(sys.argv) > 1 else "4-data.js"


def base(address):
    return re.sub(r"\s+(Frnt|Ste|Unit|Apt|Fl|Lbby|Bsmt)\b.*$", "", address, flags=re.I).strip()


def km(a, b):
    return math.hypot((a[0] - b[0]) * 111.2, (a[1] - b[1]) * 84.3)


def lookup(address, zipcode):
    url = API + urllib.parse.urlencode({"text": f"{address}, NY {zipcode}", "size": 5})
    for attempt in range(3):
        try:
            with urllib.request.urlopen(url, timeout=20) as r:
                return json.load(r)["features"]
        except Exception as e:
            err = e
            time.sleep(2 * (attempt + 1))
    print("lookup failed:", address, err)
    return []


def pick(features, address, zipcode, old):
    number = re.sub(r"\D", "", address.split()[0])
    for f in features:
        p = f["properties"]
        lon, lat = f["geometry"]["coordinates"]
        if (p.get("accuracy") == "point"
                and re.sub(r"\D", "", p.get("housenumber", "")) == number
                and p.get("postalcode") == zipcode
                and km((lat, lon), old) < 6):
            return round(lat, 6), round(lon, 6)
    return None


def main():
    text = open(PATH).read()
    m = re.fullmatch(r"var BOXES=(\[.*\]);var STREETS=(\{.*\});\s*", text, re.S)
    boxes, streets = json.loads(m[1]), json.loads(m[2])
    groups = collections.defaultdict(list)
    for i, b in enumerate(boxes):
        if str(i) in streets:
            groups[b[0], b[1]].append(i)
    fixed = failed = 0
    for old, ids in groups.items():
        if len({base(streets[str(i)][0]) for i in ids}) < 2:
            continue
        for i in ids:
            address, zipcode = base(streets[str(i)][0]), boxes[i][4][:5]
            new = pick(lookup(address, zipcode), address, zipcode, old)
            if new:
                boxes[i][0], boxes[i][1] = new
                fixed += 1
            else:
                failed += 1
                print("kept as is:", address, zipcode)
            time.sleep(0.1)
    dump = lambda x: json.dumps(x, separators=(",", ":"))
    open(PATH, "w").write(f"var BOXES={dump(boxes)};var STREETS={dump(streets)};")
    print("re-placed", fixed, "unresolved", failed)


main()
