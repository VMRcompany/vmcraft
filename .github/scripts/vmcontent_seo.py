"""Static VMContent pages for search engines: one per channel and per approved video.

Each page is the VMContent app shell with its own title, description, Open Graph tags and
JSON-LD, plus readable content inside <main> that the app replaces when it starts.
Reads public data with the publishable key (row level security limits it to public rows).
"""
import html
import json
import os
import re
import shutil
import urllib.parse
import urllib.request

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
VMC = os.path.join(ROOT, "vmcontent")
SITE = "https://vmcraft.mineholde.pro"
MARK = '<meta name="vmc-generated" content="1">'
RESERVED = {"search", "c", "v", "sitemap.xml"}


def config():
    with open(os.path.join(ROOT, "js", "vmcontent-config.js"), encoding="utf-8") as f:
        text = f.read()
    url = re.search(r'supabaseUrl:\s*"([^"]+)"', text).group(1).rstrip("/")
    key = re.search(r'anonKey:\s*"([^"]+)"', text).group(1)
    storage = re.search(r'storageUrl:\s*"([^"]+)"', text)
    storage = storage.group(1).rstrip("/") if storage else url + "/functions/v1/vmstorage"
    return url, key, storage


SUPABASE, KEY, WORKER = config()


def fetch_all(path):
    rows, offset = [], 0
    while True:
        sep = "&" if "?" in path else "?"
        req = urllib.request.Request(SUPABASE + path + sep + "limit=1000&offset=%d" % offset,
                                     headers={"apikey": KEY, "Authorization": "Bearer " + KEY})
        with urllib.request.urlopen(req, timeout=60) as r:
            page = json.loads(r.read().decode("utf-8"))
        rows += page
        if len(page) < 1000:
            return rows
        offset += 1000


def media(key):
    return WORKER + "/v/" + key if key and key.startswith("public/") else ""


def esc(s):
    return html.escape(s or "", quote=True)


def short(text, limit):
    text = re.sub(r"\s+", " ", text or "").strip()
    if len(text) <= limit:
        return text
    cut = text[:limit]
    if " " in cut[int(limit * 0.6):]:
        cut = cut[:cut.rfind(" ")]
    return cut.rstrip(" .,!?;:—-") + "…"


def iso_duration(sec):
    sec = int(sec or 0)
    return "PT%dM%dS" % (sec // 60, sec % 60)


def page(template, title, description, url, image, jsonld, body, og_type="website"):
    head = (
        "<title>%s</title>\n"
        '  <meta name="description" content="%s">\n'
        '  <link rel="canonical" href="%s">\n'
        '  <meta name="theme-color" content="#000000">\n'
        '  <meta property="og:type" content="%s">\n'
        '  <meta property="og:site_name" content="VMcraft">\n'
        '  <meta property="og:title" content="%s">\n'
        '  <meta property="og:description" content="%s">\n'
        '  <meta property="og:url" content="%s">\n'
        '  <meta property="og:image" content="%s">\n'
        '  <meta name="twitter:card" content="summary_large_image">\n'
        "  %s\n"
        '  <script type="application/ld+json">%s</script>'
    ) % (esc(title), esc(description), esc(url), og_type, esc(title), esc(description), esc(url),
         esc(image or SITE + "/images/icon.png"), MARK,
         json.dumps(jsonld, ensure_ascii=False).replace("</", "<\\/"))
    out = re.sub(r"<title>.*?<meta property=\"og:image\"[^>]*>", lambda m: head, template, count=1, flags=re.S)
    return out.replace('<main class="vmc-main" id="vmcMain" aria-live="polite"></main>',
                       '<main class="vmc-main" id="vmcMain" aria-live="polite">' + body + "</main>", 1)


def write(rel, text):
    path = os.path.join(VMC, rel, "index.html")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    old = None
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            old = f.read()
    if old != text:
        with open(path, "w", encoding="utf-8", newline="\n") as f:
            f.write(text)


def main():
    with open(os.path.join(VMC, "index.html"), encoding="utf-8") as f:
        template = re.sub(r'\s*<script type="application/ld\+json">\{"@context":"https://schema.org","@type":"WebSite".*?</script>',
                          "", f.read(), count=1, flags=re.S)
    channels = fetch_all("/rest/v1/profiles?select=id,username,display_name,description,avatar_key,"
                         "subscribers_count,videos_count&banned=eq.false&order=username")
    videos = fetch_all("/rest/v1/videos?select=id,author_id,mod_id,mod_slug,mod_title,mod_icon,description,storage_key,"
                       "thumb_key,duration_sec,likes_count,views_count,created_at&status=eq.approved&order=created_at.desc")
    by_id = {c["id"]: c for c in channels if c["username"] not in RESERVED}
    by_author = {}
    for v in videos:
        if v["author_id"] in by_id:
            by_author.setdefault(v["author_id"], []).append(v)

    keep = set()
    urls = []
    for c in by_id.values():
        name = c.get("display_name") or "@" + c["username"]
        url = SITE + "/vmcontent/" + urllib.parse.quote(c["username"]) + "/"
        vids = by_author.get(c["id"], [])
        title = "%s в VMContent от VMcraft!" % name
        desc = short(c.get("description") or "Канал %s в VMContent: обзоры модов Minecraft." % name, 300)
        items = "".join(
            '<li><a href="/vmcontent/%s/%s">%s</a></li>' % (esc(c["username"]), v["id"],
                                                             esc("Обзор на мод " + (v.get("mod_title") or "")))
            for v in vids[:100])
        avatar = media(c.get("avatar_key"))
        thumbs = "".join(
            '<a href="/vmcontent/%s/%s"><img src="%s" alt="%s" width="180" height="320"></a>'
            % (esc(c["username"]), v["id"], esc(media(v.get("thumb_key"))), esc(v.get("mod_title") or "Обзор"))
            for v in vids[:24] if v.get("thumb_key"))
        body = ('<div class="vmc-page vmc-seo"><h1>%s</h1>%s<p>@%s · %d подписчиков · %d обзоров</p>%s<div>%s</div><ul>%s</ul></div>'
                % (esc(name),
                   '<img src="%s" alt="%s" width="96" height="96">' % (esc(avatar), esc(name)) if avatar else "",
                   esc(c["username"]), c.get("subscribers_count") or 0, c.get("videos_count") or 0,
                   "<p>%s</p>" % esc(c["description"]) if c.get("description") else "", thumbs, items))
        jsonld = {"@context": "https://schema.org", "@type": "ProfilePage", "name": title, "url": url,
                  "mainEntity": {"@type": "Person", "name": name, "alternateName": "@" + c["username"],
                                 "description": c.get("description") or "", "image": media(c.get("avatar_key")) or None}}
        write(c["username"], page(template, title, desc, url, media(c.get("avatar_key")), jsonld, body, "profile"))
        keep.add(c["username"])
        urls.append(url)

        for v in vids:
            mod = v.get("mod_title") or "Minecraft"
            vurl = url + v["id"] + "/"
            lead = short(v.get("description") or "", 60).rstrip(" .!?;:") or "Видео"
            vtitle = "%s, обзор на мод %s" % (lead, mod)
            vdesc = "Видео от канала %s из VMContent! Обзор на мод %s. Смотри сейчас в VMContent." % (name, mod)
            thumb = media(v.get("thumb_key"))
            video_src = media(v.get("storage_key"))
            vbody = ('<div class="vmc-page vmc-seo"><h1>%s</h1><p><a href="/vmcontent/%s">%s</a> · %d просмотров · %d лайков</p>'
                     '%s%s%s<p><a href="https://modrinth.com/mod/%s">Мод %s на Modrinth</a></p></div>'
                     % (esc(vtitle), esc(c["username"]), esc(name), v.get("views_count") or 0, v.get("likes_count") or 0,
                        '<video controls playsinline preload="metadata" poster="%s" src="%s"></video>' % (esc(thumb), esc(video_src)) if video_src else "",
                        '<img src="%s" alt="%s" width="360" height="640">' % (esc(thumb), esc(vtitle)) if thumb else "",
                        "<p>%s</p>" % esc(v["description"]) if v.get("description") else "",
                        esc(v.get("mod_slug") or v.get("mod_id") or ""), esc(mod)))
            jsonld = {"@context": "https://schema.org", "@type": "VideoObject", "name": vtitle, "description": vdesc,
                      "uploadDate": v["created_at"], "duration": iso_duration(v.get("duration_sec")),
                      "contentUrl": media(v.get("storage_key")), "url": vurl,
                      "author": {"@type": "Person", "name": name, "url": url},
                      "interactionStatistic": {"@type": "InteractionCounter",
                                               "interactionType": {"@type": "WatchAction"},
                                               "userInteractionCount": v.get("views_count") or 0}}
            if thumb:
                jsonld["thumbnailUrl"] = thumb
            write(os.path.join(c["username"], v["id"]), page(template, vtitle, vdesc, vurl, thumb, jsonld, vbody, "video.other"))
            keep.add(c["username"] + "/" + v["id"])
            urls.append(vurl)

    for name in os.listdir(VMC):
        top = os.path.join(VMC, name)
        if not os.path.isdir(top):
            continue
        for sub in os.listdir(top):
            if os.path.isdir(os.path.join(top, sub)) and name + "/" + sub not in keep:
                shutil.rmtree(os.path.join(top, sub))
        idx = os.path.join(top, "index.html")
        if name not in keep and os.path.exists(idx):
            with open(idx, encoding="utf-8") as f:
                generated = MARK in f.read()
            if generated:
                shutil.rmtree(top)

    xml = ['<?xml version="1.0" encoding="UTF-8"?>', '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
           "  <url><loc>%s/vmcontent/</loc><changefreq>hourly</changefreq></url>" % SITE,
           "  <url><loc>%s/vmcontent/search/</loc><changefreq>daily</changefreq></url>" % SITE]
    xml += ["  <url><loc>%s</loc></url>" % esc(u) for u in urls]
    xml.append("</urlset>")
    with open(os.path.join(VMC, "sitemap.xml"), "w", encoding="utf-8", newline="\n") as f:
        f.write("\n".join(xml) + "\n")
    print("pages:", len(urls))


if __name__ == "__main__":
    main()
