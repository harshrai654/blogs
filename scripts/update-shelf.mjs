#!/usr/bin/env node
// Reads data/reading.yaml and writes data/shelf.json.
// Manga comes from AniList. Books come from Open Library, then Wikipedia,
// then Google Books. Successful lookups are reused until the entry changes
// or you pass --refresh.

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sourcePath = path.join(root, "data", "reading.yaml");
const outPath = path.join(root, "data", "shelf.json");
const refresh = process.argv.includes("--refresh");
const selfTest = process.argv.includes("--self-test");

const USER_AGENT = "HarshShelf/1.0 (personal bookshelf; https://harshrai654.github.io/blogs)";
const headers = { "User-Agent": USER_AGENT, Accept: "application/json" };

let googleApiBlocked = false;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalize(value) {
  return String(value || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function titleScore(query, candidate) {
  const q = normalize(query);
  const c = normalize(candidate);
  if (!q || !c) return 0;
  if (q === c) return 100;
  const qt = q.split(" ");
  const ct = c.split(" ");
  const qset = new Set(qt);
  const inter = ct.filter((token) => qset.has(token)).length;
  const recall = inter / qt.length;
  const precision = inter / ct.length;
  if (recall === 1 && precision === 1) return 100;
  if (recall === 1 && precision >= 0.75) return 80;
  return Math.round(recall * 40);
}

function authorMatch(author, names) {
  if (!author) return true;
  const blob = normalize((names || []).join(" "));
  const parts = normalize(author).split(" ").filter(Boolean);
  if (!parts.length || !blob) return false;
  const surname = parts[parts.length - 1];
  const token = surname.length >= 4 ? surname : [...parts].sort((a, b) => b.length - a.length)[0];
  return blob.includes(token);
}

const namedEntities = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ldquo: '"',
  rdquo: '"',
  lsquo: "'",
  rsquo: "'",
  sbquo: "'",
  bdquo: '"',
  mdash: "—",
  ndash: "–",
  hellip: "…",
};

function decodeEntities(value) {
  return String(value || "")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (match, name) => namedEntities[name.toLowerCase()] ?? match);
}

function plain(value) {
  return decodeEntities(value)
    .replace(/~![\s\S]*?!~/g, "")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s*\(Source:[\s\S]*$/i, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\*\*/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function blurb(value) {
  const text = plain(value);
  if (!text || text.includes("{{")) return "";
  if (text.length <= 320) return text;
  const cut = text.slice(0, 320);
  const space = cut.lastIndexOf(" ");
  return `${(space > 200 ? cut.slice(0, space) : cut).trim()}…`;
}

function safeUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return "";
    return url.toString();
  } catch {
    return "";
  }
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

function unquote(value) {
  const text = String(value || "").trim();
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    return text.slice(1, -1).trim();
  }
  return text;
}

function stripComment(value) {
  const text = String(value || "");
  if (text.trimStart().startsWith('"') || text.trimStart().startsWith("'")) return text;
  return text.replace(/\s+#.*$/, "");
}

function parseReading(text) {
  const sections = { manga: [], books: [] };
  let section = null;
  let current = null;

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\t/g, "  ");
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const header = trimmed.match(/^(manga|books)\s*:\s*(?:#.*)?$/);
    if (header) {
      section = header[1];
      current = null;
      continue;
    }
    if (!section) throw new Error(`Put entries under manga: or books:: ${trimmed}`);

    const item = trimmed.match(/^-\s+(.*)$/);
    if (item) {
      const rest = unquote(stripComment(item[1]).trim());
      current = {
        kind: section === "manga" ? "manga" : "book",
        title: rest.startsWith("title:") ? unquote(rest.slice("title:".length).trim()) : rest,
      };
      if (!current.title) throw new Error("An entry is missing a title");
      sections[section].push(current);
      continue;
    }

    const field = line.match(/^\s+(author|query|isbn|cover|url|note):\s*(.*)$/);
    if (!field || !current) throw new Error(`Could not parse line: ${raw}`);
    current[field[1]] = unquote(stripComment(field[2]).trim());
    if (field[1] === "isbn") current.isbn = current.isbn.replace(/[^0-9Xx]/g, "");
  }

  return [...sections.manga, ...sections.books];
}

function sameInput(record, entry) {
  const input = record.input || {};
  return (
    record.resolved === true &&
    record.kind === entry.kind &&
    input.title === entry.title &&
    (input.author || "") === (entry.author || "") &&
    (input.isbn || "") === (entry.isbn || "") &&
    (input.query || "") === (entry.query || "")
  );
}

function applyOverrides(record, entry) {
  const next = { ...record, input: { title: entry.title, author: entry.author || "", isbn: entry.isbn || "", query: entry.query || "" } };
  if (entry.cover) next.cover = safeUrl(entry.cover);
  if (entry.url) next.url = safeUrl(entry.url);
  if (entry.note) next.note = entry.note;
  else delete next.note;
  return next;
}

async function request(url, options = {}, tries = 3) {
  let response;
  for (let attempt = 0; attempt < tries; attempt++) {
    response = await fetch(url, {
      ...options,
      headers: { ...headers, ...options.headers },
      signal: AbortSignal.timeout(20000),
    });
    if (response.status !== 429 && response.status < 500) return response;
    if (attempt === tries - 1) return response;
    const retryAfter = Number(response.headers.get("retry-after"));
    await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 700 * (attempt + 1));
  }
  return response;
}

function betterBook(candidate, best) {
  if (!best) return true;
  if (candidate.score !== best.score) return candidate.score > best.score;
  const cover = Number(Boolean(candidate.doc.cover_i)) - Number(Boolean(best.doc.cover_i));
  if (cover) return cover > 0;
  const ratings = (candidate.doc.ratings_count || 0) - (best.doc.ratings_count || 0);
  if (ratings) return ratings > 0;
  return (candidate.doc.edition_count || 0) > (best.doc.edition_count || 0);
}

function record(entry, fields) {
  const item = {
    kind: entry.kind,
    resolved: true,
    input: {
      title: entry.title,
      author: entry.author || "",
      isbn: entry.isbn || "",
      query: entry.query || "",
    },
    title: fields.title || entry.title,
    creators: (fields.creators || []).filter(Boolean).slice(0, 3),
    year: fields.year || undefined,
    volumes: fields.volumes || undefined,
    chapters: fields.chapters || undefined,
    pages: fields.pages || undefined,
    score: typeof fields.score === "number" ? fields.score.toFixed(1) : undefined,
    scoreMax: typeof fields.score === "number" ? fields.scoreMax : undefined,
    status: fields.status || undefined,
    genres: (fields.genres || []).filter(Boolean).slice(0, 4),
    description: blurb(fields.description || ""),
    cover: safeUrl(fields.cover || ""),
    coverColor: /^#[0-9a-fA-F]{6}$/.test(fields.coverColor || "") ? fields.coverColor : undefined,
    url: safeUrl(fields.url || ""),
    source: fields.source,
    sourceId: fields.sourceId ? String(fields.sourceId) : undefined,
  };
  return Object.fromEntries(Object.entries(item).filter(([, value]) => {
    if (value === undefined || value === null || value === "") return false;
    if (Array.isArray(value) && value.length === 0) return false;
    return true;
  }));
}

async function resolveManga(entry) {
  const search = entry.query || entry.title;
  const query = `query ($search: String) {
    Page(perPage: 6) {
      media(search: $search, type: MANGA, sort: SEARCH_MATCH) {
        id
        title { romaji english native }
        format
        status
        chapters
        volumes
        averageScore
        popularity
        genres
        description(asHtml: false)
        siteUrl
        startDate { year }
        coverImage { extraLarge large color }
        staff(perPage: 15, sort: RELEVANCE) {
          edges { role node { name { full } } }
        }
      }
    }
  }`;
  const response = await request("https://graphql.anilist.co", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ query, variables: { search } }),
  });
  const json = await response.json();
  if (!response.ok || json.errors) {
    throw new Error(json.errors?.map((error) => error.message).join("; ") || `AniList ${response.status}`);
  }

  const ranked = (json.data?.Page?.media || [])
    .map((media) => {
      const names = [media.title?.english, media.title?.romaji, media.title?.native].filter(Boolean);
      return {
        media,
        score: Math.max(...names.map((name) => titleScore(search, name))),
      };
    })
    .filter((item) => item.score >= 90 && item.media.format === "MANGA")
    .sort((a, b) => b.score - a.score || (b.media.popularity || 0) - (a.media.popularity || 0));

  const media = ranked[0]?.media;
  if (!media) return null;

  const creators = [];
  for (const edge of [...(media.staff?.edges || [])].sort((a, b) => roleRank(a.role) - roleRank(b.role))) {
    const name = edge.node?.name?.full;
    if (!name || !isCreatorRole(edge.role) || creators.includes(name)) continue;
    creators.push(name);
  }

  const score = media.averageScore ? round1(media.averageScore / 10) : undefined;
  return record(entry, {
    title: media.title?.english || media.title?.romaji || entry.title,
    creators,
    year: media.startDate?.year,
    volumes: media.volumes,
    chapters: media.chapters,
    score,
    scoreMax: 10,
    status: media.status,
    genres: media.genres,
    description: media.description,
    cover: media.coverImage?.extraLarge || media.coverImage?.large,
    coverColor: media.coverImage?.color,
    url: media.siteUrl,
    source: "anilist",
    sourceId: media.id,
  });
}

function isCreatorRole(role) {
  const text = String(role || "").toLowerCase();
  if (/translat|letter|editor|assistant|touch-up|producer/.test(text)) return false;
  return /story|art|original|author|illustrat/.test(text);
}

function roleRank(role) {
  const text = String(role || "").toLowerCase();
  if (text.includes("story") && text.includes("art")) return 0;
  if (text.includes("story") || text.includes("original") || text.includes("author")) return 1;
  if (text.includes("art") || text.includes("illustrat")) return 2;
  return 3;
}

async function lookupOpenLibrary(entry) {
  const search = entry.query || entry.title;
  const attempts = [];
  if (entry.author) attempts.push({ title: search, author: entry.author });
  attempts.push({ title: search });

  let best = null;
  for (const attempt of attempts) {
    const url = new URL("https://openlibrary.org/search.json");
    url.searchParams.set("title", attempt.title);
    if (attempt.author) url.searchParams.set("author", attempt.author);
    url.searchParams.set("limit", "8");
    url.searchParams.set(
      "fields",
      "key,title,author_name,first_publish_year,cover_i,ratings_average,ratings_count,number_of_pages_median,edition_count",
    );
    const response = await request(url);
    if (!response.ok) continue;
    const json = await response.json();
    for (const doc of json.docs || []) {
      const score = titleScore(search, doc.title);
      if (score < 90) continue;
      if (entry.author && !authorMatch(entry.author, doc.author_name)) continue;
      const candidate = { score, doc };
      if (betterBook(candidate, best)) best = candidate;
    }
    if (best?.score === 100 && best.doc.cover_i) break;
    await sleep(250);
  }
  if (!best) return null;

  const doc = best.doc;
  let description = "";
  const work = await request(`https://openlibrary.org${doc.key}.json`);
  if (work.ok) {
    const json = await work.json();
    description = typeof json.description === "string" ? json.description : json.description?.value || "";
  }

  const ratings = doc.ratings_count || 0;
  return record(entry, {
    title: doc.title,
    creators: doc.author_name,
    year: doc.first_publish_year,
    pages: doc.number_of_pages_median ? Math.round(doc.number_of_pages_median) : undefined,
    score: doc.ratings_average && ratings >= 10 ? round1(doc.ratings_average) : undefined,
    scoreMax: 5,
    description,
    cover: doc.cover_i ? `https://covers.openlibrary.org/b/id/${doc.cover_i}-L.jpg` : "",
    url: `https://openlibrary.org${doc.key}`,
    source: "openlibrary",
    sourceId: doc.key,
  });
}

async function lookupWikipedia(entry) {
  const search = entry.query || entry.title;
  const url = new URL("https://en.wikipedia.org/w/api.php");
  url.searchParams.set("action", "query");
  url.searchParams.set("generator", "search");
  url.searchParams.set("gsrsearch", entry.author ? `${search} ${entry.author}` : search);
  url.searchParams.set("gsrlimit", "6");
  url.searchParams.set("gsrnamespace", "0");
  url.searchParams.set("prop", "extracts");
  url.searchParams.set("exintro", "1");
  url.searchParams.set("explaintext", "1");
  url.searchParams.set("exchars", "400");
  url.searchParams.set("format", "json");

  const response = await request(url);
  if (!response.ok) return null;
  const json = await response.json();
  let best = null;
  for (const page of Object.values(json.query?.pages || {})) {
    if (/disambiguation/i.test(page.title)) continue;
    const bare = page.title.replace(/\s*\([^)]*\)\s*$/, "");
    const score = Math.max(titleScore(search, bare), titleScore(search, page.title));
    if (score < 90) continue;
    if (entry.author && !authorMatch(entry.author, [page.extract || "", page.title])) continue;
    if (!best || score > best.score) best = { score, page };
  }
  if (!best) return null;

  const slug = encodeURIComponent(best.page.title.replace(/ /g, "_"));
  const [summaryResponse, imageResponse] = await Promise.all([
    request(`https://en.wikipedia.org/api/rest_v1/page/summary/${slug}`),
    request(wikiImageUrl(best.page.title)),
  ]);
  const summary = summaryResponse.ok ? await summaryResponse.json() : {};
  const images = imageResponse.ok ? await imageResponse.json() : {};
  const imagePage = Object.values(images.query?.pages || {})[0];
  const cover = stripQuery(imagePage?.thumbnail?.source || summary.thumbnail?.source || "");
  const extract = summary.extract || best.page.extract || "";
  const year = Number((extract.match(/\b(?:19|20)\d{2}\b/) || [])[0]) || undefined;

  return record(entry, {
    title: (summary.titles?.normalized || summary.title || entry.title).replace(/\s*\([^)]*\)\s*$/, ""),
    creators: entry.author ? [entry.author] : [],
    year,
    description: extract,
    cover,
    url: summary.content_urls?.desktop?.page,
    source: "wikipedia",
    sourceId: best.page.pageid,
  });
}

function stripQuery(value) {
  const url = safeUrl(value);
  if (!url) return "";
  const parsed = new URL(url);
  parsed.search = "";
  return parsed.toString();
}

function wikiImageUrl(title) {
  const url = new URL("https://en.wikipedia.org/w/api.php");
  url.searchParams.set("action", "query");
  url.searchParams.set("titles", title);
  url.searchParams.set("prop", "pageimages");
  url.searchParams.set("piprop", "thumbnail");
  url.searchParams.set("pithumbsize", "800");
  url.searchParams.set("pilicense", "any");
  url.searchParams.set("format", "json");
  return url;
}

async function lookupGoogle(entry) {
  const fromApi = await lookupGoogleApi(entry);
  if (fromApi) return fromApi;
  if (!entry.isbn) return null;
  return lookupGoogleIsbnPage(entry);
}

async function lookupGoogleApi(entry) {
  if (googleApiBlocked) return null;
  const search = entry.query || entry.title;
  const q = entry.isbn
    ? `isbn:${entry.isbn}`
    : `intitle:${search}${entry.author ? ` inauthor:${entry.author}` : ""}`;
  const url = new URL("https://www.googleapis.com/books/v1/volumes");
  url.searchParams.set("q", q);
  url.searchParams.set("maxResults", "5");
  url.searchParams.set("printType", "books");
  const response = await request(url, {}, 1);
  if (response.status === 429) {
    googleApiBlocked = true;
    console.log("Google Books API quota is exhausted; using the public book page when an ISBN is set.");
    return null;
  }
  if (!response.ok) return null;
  const json = await response.json();
  let best = null;
  for (const item of json.items || []) {
    const info = item.volumeInfo || {};
    const score = titleScore(search, info.title);
    if (score < 90) continue;
    if (entry.author && !authorMatch(entry.author, info.authors)) continue;
    if (!best || score > best.score) best = { score, item, info };
  }
  if (!best) return null;
  return googleRecord(entry, best.item.id, best.info);
}

async function openLibraryIsbnCover(isbn) {
  const url = `https://covers.openlibrary.org/b/isbn/${isbn}-L.jpg?default=false`;
  const response = await request(url, { headers: { Accept: "image/*" } }, 1);
  if (!response.ok) return "";
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length < 3000) return "";
  return `https://covers.openlibrary.org/b/isbn/${isbn}-L.jpg`;
}

async function googleCover(id) {
  const large = `https://books.google.com/books/content?id=${id}&printsec=frontcover&img=1&zoom=1&h=600`;
  const response = await request(large, { headers: { Accept: "image/*" } }, 1);
  const type = response.headers.get("content-type") || "";
  await response.arrayBuffer().catch(() => {});
  if (response.ok && type.includes("jpeg")) return large;
  return `https://books.google.com/books/content?id=${id}&printsec=frontcover&img=1&zoom=1`;
}

async function lookupGoogleIsbnPage(entry) {
  const response = await request(`https://books.google.com/books?vid=ISBN${entry.isbn}&hl=en`, {
    headers: { Accept: "text/html", "User-Agent": USER_AGENT },
  }, 1);
  if (!response.ok) return null;
  const html = await response.text();
  const id = (html.match(/[?&]id=([A-Za-z0-9_-]{12})/) || [])[1];
  if (!id) return null;
  const title = metaContent(html, "title") || cellText(html, "Title");
  const search = entry.query || entry.title;
  if (titleScore(search, title) < 90) return null;
  const author = cellText(html, "Author");
  if (entry.author && author && !authorMatch(entry.author, [author])) return null;
  const published = cellText(html, "Publisher");
  const length = cellText(html, "Length");
  return googleRecord(entry, id, {
    title,
    authors: author ? [author] : entry.author ? [entry.author] : [],
    publishedDate: (published.match(/\b(?:19|20)\d{2}\b/) || [])[0],
    pageCount: Number((length.match(/\d+/) || [])[0]) || undefined,
    description: metaContent(html, "description"),
  });
}

async function googleRecord(entry, id, info) {
  const year = Number(String(info.publishedDate || "").slice(0, 4)) || undefined;
  const ratings = info.ratingsCount || 0;
  return record(entry, {
    title: info.title,
    creators: info.authors,
    year,
    pages: info.pageCount,
    score: info.averageRating && ratings >= 10 ? round1(info.averageRating) : undefined,
    scoreMax: 5,
    description: info.description,
    cover: await googleCover(id),
    url: `https://books.google.com/books?id=${id}`,
    source: "googlebooks",
    sourceId: id,
  });
}

function metaContent(html, name) {
  const match = html.match(new RegExp(`<meta name="${name}" content="([^"]*)"`, "i"));
  return match ? decodeEntities(match[1]) : "";
}

function cellText(html, label) {
  const match = html.match(
    new RegExp(`metadata_label">(?:\\s*<span[^>]*>)?\\s*${label}\\s*(?:</span>)?\\s*</td>\\s*<td class="metadata_value">([\\s\\S]*?)</td>`, "i"),
  );
  return match ? plain(match[1]) : "";
}

function placeholder(entry) {
  return {
    kind: entry.kind,
    resolved: false,
    input: {
      title: entry.title,
      author: entry.author || "",
      isbn: entry.isbn || "",
      query: entry.query || "",
    },
    title: entry.title,
    creators: entry.author ? [entry.author] : [],
  };
}

async function soft(label, fn) {
  try {
    return await fn();
  } catch (error) {
    console.log(`  ${label} skipped: ${error.message}`);
    return null;
  }
}

function reusable(record) {
  if (!record?.resolved) return false;
  const cover = record.cover || "";
  if (cover.includes("books.google.com") && !cover.includes("h=600")) return false;
  return true;
}

async function resolveEntry(entry) {
  if (entry.kind === "manga") return resolveManga(entry);
  const openLibrary = await lookupOpenLibrary(entry);
  if (openLibrary?.cover && !entry.isbn) return openLibrary;
  await sleep(250);
  const wikipedia = await soft("Wikipedia", () => lookupWikipedia(entry));
  const isbnCover = entry.isbn ? await openLibraryIsbnCover(entry.isbn) : "";
  if ((wikipedia?.cover || isbnCover) && !(openLibrary?.cover)) {
    const chosen = wikipedia || record(entry, {
      title: entry.title,
      creators: entry.author ? [entry.author] : [],
      cover: isbnCover,
      source: "openlibrary",
      sourceId: entry.isbn,
    });
    if (isbnCover) chosen.cover = isbnCover;
    return chosen;
  }
  if (openLibrary?.cover) return openLibrary;
  await sleep(250);
  const google = await soft("Google Books", () => lookupGoogle(entry));
  return google?.cover ? google : openLibrary || wikipedia || google;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function runSelfTest() {
  assert(titleScore("GTO", "GTO") === 100, "GTO exact");
  assert(titleScore("One Punch Man", "One-Punch Man") === 100, "One Punch hyphen");
  assert(titleScore("Yotsuba&!", "Yotsuba&!") === 100, "Yotsuba exact");
  assert(titleScore("The Fable", "The Fable: The Second Contact") < 90, "Fable sequel");
  assert(titleScore("The Three-Body Problem", "The Three Body Problem") === 100, "hyphen fold");
  assert(titleScore("The Three-Body Problem", "Death's End (The Three-Body Problem Series Book 3)") < 90, "series book");
  assert(titleScore("Daemon", "Hayalet Program Daemon") < 90, "translated daemon");
  assert(authorMatch("Liu Cixin", ["Cixin Liu"]) === true, "cixin");
  assert(authorMatch("Liu Cixin", ["刘慈欣"]) === false, "han name");
  assert(authorMatch("Blake Crouch", ["Blake Crouch"]) === true, "crouch");
  const parsed = parseReading(`
manga:
  - title: One Punch Man
books:
  - title: Daemon
    author: Daniel Suarez
  - Bare Title
`);
  assert(parsed.length === 3, "parse count");
  assert(parsed[1].author === "Daniel Suarez", "author field");
  assert(parsed[2].title === "Bare Title" && parsed[2].kind === "book", "bare title");
  console.log("self-test ok");
}

async function main() {
  if (selfTest) {
    runSelfTest();
    if (process.argv.includes("--self-test") && process.argv.length === 3) return;
  }

  const entries = parseReading(await readFile(sourcePath, "utf8"));
  let previous = [];
  try {
    previous = JSON.parse(await readFile(outPath, "utf8")).items || [];
  } catch {
    previous = [];
  }

  const items = [];
  for (const entry of entries) {
    const cached = previous.find((item) => sameInput(item, entry));
    if (cached && reusable(cached) && !refresh) {
      items.push(applyOverrides(cached, entry));
      console.log(`cached  ${entry.kind.padEnd(5)} ${entry.title}`);
      continue;
    }
    try {
      const resolved = await resolveEntry(entry);
      const item = applyOverrides(resolved || placeholder(entry), entry);
      items.push(item);
      console.log(
        `${item.resolved ? "found" : "missing"}   ${entry.kind.padEnd(5)} ${entry.title} -> ${item.title} [${item.source || "none"}${item.sourceId ? " " + item.sourceId : ""}]`,
      );
    } catch (error) {
      items.push(applyOverrides(placeholder(entry), entry));
      console.log(`error   ${entry.kind.padEnd(5)} ${entry.title}: ${error.message}`);
    }
    await sleep(350);
  }

  const nextItems = JSON.stringify(items);
  const prevItems = JSON.stringify(previous);
  if (nextItems === prevItems) {
    console.log("Shelf metadata already up to date.");
    return;
  }

  const shelf = {
    generated: new Date().toISOString(),
    items,
  };
  await writeFile(outPath, `${JSON.stringify(shelf, null, 2)}\n`);
  const missing = items.filter((item) => !item.resolved).length;
  console.log(`Wrote ${path.relative(root, outPath)} (${items.length} titles, ${missing} unresolved).`);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
