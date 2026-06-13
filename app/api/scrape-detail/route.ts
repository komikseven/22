import { NextRequest, NextResponse } from "next/server"
import { cached, TTL } from "@/lib/redis"

export const runtime = "nodejs"
export const revalidate = 0

const SITE_BASE = "https://komik7.my.id"

function decodeHtml(text: string): string {
  return (text || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&#8217;/g, "'")
    .replace(/&#8211;/g, "-")
    .replace(/&nbsp;/g, " ")
}

async function scrapeDetail(slug: string) {
  const url = `${SITE_BASE}/manga/${slug}/`
  const res = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0" },
    next: { revalidate: 3600 },
  })
  if (!res.ok) return {}
  const html = await res.text()

  // 1. Thumbnail — dari og:image (coba kedua urutan atribut, WP sering balik-balik)
  let thumbnail: string | undefined
  const ogImgMatch1 = html.match(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/)
  const ogImgMatch2 = html.match(/<meta[^>]+content="([^"]+)"[^>]+property="og:image"/)
  const rawThumb = (ogImgMatch1 || ogImgMatch2)?.[1]
  // Filter out site icon / favicon — bukan cover komik
  if (rawThumb && !rawThumb.includes('cropped-KOMIK7') && !rawThumb.includes('favicon')) {
    thumbnail = rawThumb
  }
  // Fallback: cari img pertama di dalam div.thumb / div.cover
  if (!thumbnail) {
    const thumbDivMatch = html.match(/<div[^>]*class="[^"]*(?:thumb|cover|series-thumb)[^"]*"[^>]*>[\s\S]*?<img[^>]+src="([^"]+)"/)
    if (thumbDivMatch) thumbnail = thumbDivMatch[1]
  }

  // 2. Type — coba semua pola yang mungkin ada di HTML komik7
  let mangaType: string | undefined

  // Pola 1: link filter di halaman list → ?type=Manhwa atau ?order=title&type=Manhwa
  const typeP1 = html.match(/[?&](?:amp;)?type=(Manga|Manhwa|Manhua)/i)
  if (typeP1) mangaType = typeP1[1]

  // Pola 2: tabel info — "Tipe" diikuti link/span berisi tipe
  if (!mangaType) {
    const typeP2 = html.match(/(?:Tipe|Type)[^<]*<\/[^>]+>[\s\S]{0,100}(Manga|Manhwa|Manhua)/i)
    if (typeP2) mangaType = typeP2[1]
  }

  // Pola 3: class atau id yang berisi "type" lalu diikuti teks
  if (!mangaType) {
    const typeP3 = html.match(/class="[^"]*(?:type|tipe)[^"]*"[^>]*>[\s\S]{0,50}(Manga|Manhwa|Manhua)/i)
    if (typeP3) mangaType = typeP3[1]
  }

  // Pola 4: meta property atau nama berisi type
  if (!mangaType) {
    const typeP4 = html.match(/(?:property|name)="[^"]*type[^"]*"[^>]+content="(Manga|Manhwa|Manhua)"/i)
    if (typeP4) mangaType = typeP4[1]
  }

  // Pola 5: cari kata Manhwa/Manhua di 8000 char pertama HTML (meta/header)
  // Cek Manhwa & Manhua dulu sebelum Manga agar tidak false positive
  if (!mangaType) {
    const htmlHead = html.slice(0, 8000)
    if (/\bManhua\b/i.test(htmlHead)) mangaType = "Manhua"
    else if (/\bManhwa\b/i.test(htmlHead)) mangaType = "Manhwa"
    else if (/\bManga\b/i.test(htmlHead)) mangaType = "Manga"
  }

  // Pola 6 (fallback paling reliable): WP Tags API — komik7 selalu tag tiap komik dengan Manhua/Manhwa/Manga
  if (!mangaType) {
    try {
      // Cari category ID dari slug, lalu ambil 1 post, lalu cek tag-nya
      const catRes = await fetch(
        `https://komik7.my.id/wp-json/wp/v2/categories?slug=${encodeURIComponent(slug)}&per_page=1&_fields=id`,
        { headers: { "User-Agent": "Mozilla/5.0" }, next: { revalidate: 3600 } }
      )
      if (catRes.ok) {
        const cats = await catRes.json() as Array<{ id: number }>
        if (cats.length > 0) {
          const catId = cats[0].id
          const postRes = await fetch(
            `https://komik7.my.id/wp-json/wp/v2/posts?categories=${catId}&per_page=1&_fields=tags`,
            { headers: { "User-Agent": "Mozilla/5.0" }, next: { revalidate: 3600 } }
          )
          if (postRes.ok) {
            const posts = await postRes.json() as Array<{ tags?: number[] }>
            if (posts.length > 0 && posts[0].tags?.length) {
              const tagIds = posts[0].tags.slice(0, 20).join(",")
              const tagRes = await fetch(
                `https://komik7.my.id/wp-json/wp/v2/tags?include=${tagIds}&per_page=20&_fields=name`,
                { headers: { "User-Agent": "Mozilla/5.0" }, next: { revalidate: 3600 } }
              )
              if (tagRes.ok) {
                const tags = await tagRes.json() as Array<{ name: string }>
                const names = tags.map(t => t.name)
                if (names.some(n => /manhua/i.test(n))) mangaType = "Manhua"
                else if (names.some(n => /manhwa/i.test(n))) mangaType = "Manhwa"
                else if (names.some(n => /manga/i.test(n))) mangaType = "Manga"
              }
            }
          }
        }
      }
    } catch { /* ignore */ }
  }

  // 3. Sinopsis — prioritas dari blok HTML langsung (lebih lengkap dari meta yang terpotong ~160 char)
  let sinopsis: string | undefined

  // Prioritas 1: Heading "Sinopsis" → ambil semua paragraf berikutnya sampai blok info/chapter
  const sinopsisBlockMatch = html.match(
    /(?:Sinopsis|Synopsis)[^<]*<\/h[2-4]>([\s\S]*?)(?=<(?:table|div[^>]*class="[^"]*(?:manga-info|series-info|post-info|info-manga|chapter|eplister))[^>]*>|<h[2-4][^>]*>(?:Chapter|Daftar))/i
  )
  if (sinopsisBlockMatch) {
    let raw = sinopsisBlockMatch[1]
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/<style[\s\S]*?<\/style>/gi, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim()
    raw = decodeHtml(raw)
    // Potong kalau ketemu teks metadata (tanda sinopsis sudah habis)
    const cutoff = raw.search(/(?:Dirilis|Penulis|Serialisasi|Status|Artist)\s*:\s*\S|Dirilis\s+\d{4}/i)
    if (cutoff > 30) raw = raw.slice(0, cutoff).trim()
    if (raw.length >= 30) sinopsis = raw
  }

  // Prioritas 2: div dengan class summary/description (tema MangaStream/Madara)
  if (!sinopsis || sinopsis.length < 30) {
    const summaryMatch = html.match(
      /<div[^>]*class="[^"]*(?:summary__content|manga-excerpt|entry-summary|description-summary)[^"]*"[^>]*>([\s\S]*?)<\/div>/i
    )
    if (summaryMatch) {
      let raw = summaryMatch[1]
        .replace(/<script[\s\S]*?<\/script>/gi, "")
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim()
      raw = decodeHtml(raw)
      if (raw.length >= 30) sinopsis = raw
    }
  }

  // Prioritas 3: og:description (sering terpotong ~160 char tapi lebih baik dari kosong)
  if (!sinopsis || sinopsis.length < 30) {
    const ogDescMatch =
      html.match(/<meta[^>]+property="og:description"[^>]+content="([^"]+)"/) ||
      html.match(/<meta[^>]+content="([^"]+)"[^>]+property="og:description"/)
    if (ogDescMatch) sinopsis = decodeHtml(ogDescMatch[1])
  }

  // Prioritas 4: meta name="description"
  if (!sinopsis || sinopsis.length < 30) {
    const metaDescMatch =
      html.match(/<meta[^>]+name="description"[^>]+content="([^"]+)"/) ||
      html.match(/<meta[^>]+content="([^"]+)"[^>]+name="description"/)
    if (metaDescMatch) sinopsis = decodeHtml(metaDescMatch[1])
  }

  // 4. Score — coba berbagai pola HTML komik7
  let score: string | undefined
  // Pola: nilai rating dalam span/div sebelum atau sesudah label "Rating"
  const scorePatterns = [
    /(?:rating|nilai)[^<]*<\/[^>]+>\s*<[^>]+>\s*(\d+(?:[.,]\d+)?)/i,
    /(\d+(?:[.,]\d+)?)\s*<\/[^>]+>\s*[^<]*(?:rating|score)/i,
    /class="[^"]*(?:rating|score)[^"]*"[^>]*>\s*(\d+(?:[.,]\d+)?)/i,
    /itemprop="ratingValue"[^>]*>\s*(\d+(?:[.,]\d+)?)/i,
    /ratingValue[^>]*content="(\d+(?:[.,]\d+)?)"/i,
  ]
  for (const pat of scorePatterns) {
    const m = html.match(pat)
    if (m) { score = m[1].replace(",", "."); break }
  }

  // 5. Status — coba berbagai pola HTML komik7
  let status: string | undefined
  const statusPatterns = [
    /Status\s*<\/(?:b|strong|span|td|th|dt)[^>]*>\s*(?:<[^>]+>)*\s*(Ongoing|Completed|Hiatus|Tamat|Berlangsung)/i,
    /Status[^<]*<\/[^>]+>\s*<[^>]+>\s*(Ongoing|Completed|Hiatus|Tamat|Berlangsung)/i,
    /"status"[^>]*>\s*<[^>]+>\s*(Ongoing|Completed|Hiatus)/i,
    /(?:Ongoing|Completed|Hiatus|Tamat|Berlangsung)(?=\s*<\/(?:span|a|em|td|li))/i,
  ]
  for (const pat of statusPatterns) {
    const m = html.match(pat)
    if (m) {
      status = m[1] || m[0].match(/(Ongoing|Completed|Hiatus|Tamat|Berlangsung)/i)?.[1]
      // Normalize ke English
      if (status?.toLowerCase() === "tamat") status = "Completed"
      if (status?.toLowerCase() === "berlangsung") status = "Ongoing"
      break
    }
  }

  // 6. Author & Artist
  let author: string | undefined
  let artist: string | undefined
  const authorMatch = html.match(/Penulis\s*<\/[^>]+>\s*<[^>]+>([^<]+)</)
  if (authorMatch) author = decodeHtml(authorMatch[1].trim())
  const artistMatch = html.match(/Artist\s*<\/[^>]+>\s*<[^>]+>([^<]+)</)
  if (artistMatch) artist = decodeHtml(artistMatch[1].trim())

  // 7. Genre — dari link /genres/[slug]/
  const genreMatches = [...html.matchAll(/\/genres\/([^/]+)\/[^>]*>([^<]+)</gi)]
  const genres = genreMatches
    .map(m => decodeHtml(m[2].trim()))
    .filter(g => g.length > 0 && g.length < 30)

  return { mangaType, sinopsis, thumbnail, score, status, author, artist, genres }
}

export async function GET(req: NextRequest) {
  const slug = new URL(req.url).searchParams.get("slug")
  if (!slug) return NextResponse.json({}, { status: 400 })

  try {
    const detail = await cached(
      `komiku:detail:v3:${slug}`,
      TTL.seriesDetail,
      () => scrapeDetail(slug)
    )
    return NextResponse.json(detail)
  } catch {
    return NextResponse.json({})
  }
}
