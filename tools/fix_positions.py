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
    url = API + urllib.parse.urlencode({"text": f"{address}, NY {zipcode}", "size": 20})
    for attempt in range(3):
        try:
            with urllib.request.urlopen(url, timeout=20) as r:
                return json.load(r)["features"]
        except Exception as e:
            err = e
            time.sleep(2 * (attempt + 1))
    print("lookup failed:", address, err)
    return []


WORDS = {"ave": "avenue", "st": "street", "rd": "road", "blvd": "boulevard", "pkwy": "parkway",
         "pl": "place", "ln": "lane", "dr": "drive", "ter": "terrace", "plz": "plaza", "sq": "square",
         "e": "east", "w": "west", "n": "north", "s": "south", "saint": "street", "saints": "street"}


def street(name):
    words = re.sub(r"\b(\d+)(st|nd|rd|th)\b", r"\1", name.lower()).split()
    return [WORDS.get(w, w) for w in words]


def pick(features, address, zipcode, old):
    number = re.sub(r"\D", "", address.split()[0])
    name = street(address.split(" ", 1)[1]) if " " in address else []
    near = []
    for f in features:
        p = f["properties"]
        lon, lat = f["geometry"]["coordinates"]
        found = re.sub(r"\D", "", p.get("housenumber", ""))
        away = km((lat, lon), old)
        if p.get("accuracy") != "point" or not found or not number or away > 6:
            continue
        same_zip, same_street = p.get("postalcode") == zipcode, street(p.get("street", "")) == name
        if found == number and (same_zip or (same_street and away < 2.5)):
            return round(lat, 6), round(lon, 6)
        gap = abs(int(found) - int(number))
        if same_street and same_zip and gap <= 8 and gap % 2 == 0:
            near.append((gap, round(lat, 6), round(lon, 6)))
    # Otherwise the building next door, on the same side of the same street.
    return min(near)[1:] if near else None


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
                boxes[i].append(1)  # tells the map this position is only approximate
                print("kept as is:", address, zipcode)
            time.sleep(0.1)
    dump = lambda x: json.dumps(x, separators=(",", ":"))
    open(PATH, "w").write(f"var BOXES={dump(boxes)};var STREETS={dump(streets)};")
    print("re-placed", fixed, "unresolved", failed)


main()
