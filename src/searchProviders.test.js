import assert from "node:assert/strict";
import { test } from "node:test";
import { candidatePassesRelevance, searchImages, searchWeb } from "./searchProviders.js";

test("relevance gate requires the requested subject in candidate metadata", () => {
  const lambo = { title: "Lamborghini Revuelto orange", pageUrl: "https://example.com/revuelto", imageUrl: "https://cdn.example.com/revuelto.jpg" };
  assert.equal(candidatePassesRelevance("Lamborghini", lambo), true);
  assert.equal(candidatePassesRelevance("Lamborghini Revuelto", lambo), true);
  assert.equal(
    candidatePassesRelevance("Lamborghini Revuelto", { title: "Lamborghini Huracan EVO", pageUrl: "https://example.com/h", imageUrl: "https://cdn.example.com/h.jpg" }),
    false,
    "a Huracan title lacks the exact model token"
  );
  assert.equal(
    candidatePassesRelevance("Lamborghini Revuelto", { title: "Lamborghini Revuelto in Monaco", pageUrl: "https://example.com/x", imageUrl: "https://cdn.example.com/y.jpg" }),
    true
  );
  assert.equal(
    candidatePassesRelevance("Lamborghini", { title: "How to Draw a Lamborghini", pageUrl: "https://example.com/draw", imageUrl: "https://cdn.example.com/draw.jpg" }),
    false,
    "drawing tutorials are not photographs"
  );
  assert.equal(
    candidatePassesRelevance("red Lamborghini Aventador", { title: "Lamborghini Aventador red rear view", pageUrl: "https://example.com/a", imageUrl: "https://cdn.example.com/a.jpg" }),
    true,
    "color is a soft preference, brand+model are required"
  );
  assert.equal(
    candidatePassesRelevance("Lamborghini Revuelto", {
      title: "Image result for Lamborghini Revuelto",
      pageUrl: "https://www.bing.com/images/search?q=Lamborghini+Revuelto",
      imageUrl: "https://tse2.mm.bing.net/th/id/OIP.mandir"
    }),
    false,
    "the query echoed in a search URL or generic alt is not relevance evidence"
  );
});

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64"
);

function stubFetch(routes) {
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const href = String(url);
    for (const [match, respond] of routes) {
      if (href.includes(match)) return respond(href);
    }
    return new Response("not found", { status: 404 });
  };
  return () => {
    globalThis.fetch = original;
  };
}

test("web search deduplicates the same source across providers", async () => {
  const restore = stubFetch([
    ["en.wikipedia.org/w/api.php", () => new Response(JSON.stringify({
      query: { search: [{ title: "History of computing", snippet: "…", pageid: 42 }] }
    }), { status: 200, headers: { "content-type": "application/json" } })],
    ["html.duckduckgo.com", () => new Response(
      `<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fen.wikipedia.org%2F%3Fcurid%3D42">History of computing</a>` +
      `<a class="result__snippet" href="//duckduckgo.com/l/?uddg=x">Computing history.</a>` +
      `<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fhistory">History</a>` +
      `<a class="result__snippet" href="//duckduckgo.com/l/?uddg=y">A history page.</a>`,
      { status: 200 }
    )]
  ]);
  try {
    const out = await searchWeb("history of computing", { limit: 5, providers: ["wikipedia", "duckduckgo"] });
    const urls = out.results.map(result => result.url);
    assert.equal(new Set(urls).size, urls.length, `duplicates removed: ${urls.join(", ")}`);
    assert.ok(urls.length >= 2, "both providers contributed");
    assert.ok(out.results.every(result => result.provider && result.providerLabel), "attribution retained");
  } finally {
    restore();
  }
});

function bingChunk(id, { media, title, page, domain }) {
  return `<a href="/images/search?view=detailV2&amp;mediaurl=${encodeURIComponent(media)}&amp;q=Lamborghini"><div class="img_cont hoff"><img class="mimg" src="https://tse1.mm.bing.net/th/id/OIP.${id}?w=308&h=180" alt="Image result for Lamborghini"/></div></a><div class="img_info hon"><div class="lnkw"><a title="${domain}" href="${page}">${domain}</a></div></div><a class="inflnk" aria-label="${title}" href="/images/search?view=detailV2">x</a>`;
}

test("image search attaches a validated preview and keeps the source page", async () => {
  const restore = stubFetch([
    ["bing.com/images/search", () => new Response(
      bingChunk("car", {
        media: "https://example.com/car.jpg",
        title: "Lamborghini Huracan on road",
        page: "https://example.com/lamborghini-huracan",
        domain: "example.com"
      }),
      { status: 200 }
    )],
    ["tse1.mm.bing.net", () => new Response(PNG_1X1, { status: 200, headers: { "content-type": "image/png" } })]
  ]);
  try {
    const out = await searchImages("Lamborghini", { limit: 2, providers: ["bing"] });
    assert.equal(out.results.length, 1);
    const [result] = out.results;
    assert.equal(result.retrievalStatus, "attached");
    assert.match(result.dataUrl, /^data:image\/png;base64,/);
    assert.equal(result.provider, "bing");
    assert.equal(result.title, "Lamborghini Huracan on road", "the result keeps its own aria title, not the generic alt");
    assert.equal(result.pageUrl, "https://example.com/lamborghini-huracan", "the source page comes from the lnkw anchor");
    assert.equal(result.imageUrl, "https://example.com/car.jpg", "the original comes from mediaurl");
  } finally {
    restore();
  }
});

test("mixed provider results: only validated images attach, article pages are rejected", async () => {
  const anchor = (id, page) => bingChunk(id, {
    media: page,
    title: `Lamborghini article ${id}`,
    page,
    domain: "example.com"
  });
  const page = [
    anchor("a1", "https://example.com/article-one"),
    anchor("a2", "https://example.com/article-two"),
    anchor("b1", "https://example.com/car1"),
    anchor("b2", "https://example.com/car2"),
    anchor("b3", "https://example.com/car3")
  ].join("");
  const restore = stubFetch([
    ["OIP.a1", () => new Response("<html><title>Article</title>not an image</html>", { status: 200, headers: { "content-type": "text/html" } })],
    ["OIP.a2", () => new Response("<html><title>Article</title>not an image</html>", { status: 200, headers: { "content-type": "text/html" } })],
    ["tse1.mm.bing.net", (href) => {
      const id = /OIP\.(\w+)/.exec(href)?.[1] || "x";
      return new Response(Buffer.concat([PNG_1X1, Buffer.from(id)]), { status: 200, headers: { "content-type": "image/png" } });
    }],
    ["bing.com/images/search", () => new Response(page, { status: 200 })]
  ]);
  try {
    const out = await searchImages("Lamborghini", { limit: 4, providers: ["bing"] });
    const attached = out.results.filter(result => result.retrievalStatus === "attached");
    assert.equal(attached.length, 3, "only the three genuine images attach");
    assert.equal(
      out.results.filter(result => result.retrievalStatus === "unsupported_type").length,
      2,
      "HTML article pages are rejected by content, not counted as images"
    );
    assert.equal(out.limit, 4);
  } finally {
    restore();
  }
});

test("a blocked Google Images answer is reported, never bypassed or fabricated", async () => {
  const restore = stubFetch([
    ["google.com/search", () => new Response("<html><title>Google Search</title>Please click enablejs</html>", { status: 200 })]
  ]);
  try {
    const out = await searchImages("Lamborghini", { limit: 2, providers: ["google"] }).catch(error => error);
    assert.equal(out?.code, "search_unavailable");
    assert.deepEqual(out.failures, [{ provider: "google", code: "provider_unavailable" }]);
  } finally {
    restore();
  }
});

test("Brave without a configured key reports not_configured instead of silence", async () => {
  const saved = process.env.BRAVE_SEARCH_API_KEY;
  delete process.env.BRAVE_SEARCH_API_KEY;
  try {
    const out = await searchWeb("anything", { limit: 2, providers: ["brave"] }).catch(error => error);
    assert.equal(out?.code, "search_unavailable");
    assert.deepEqual(out.failures, [{ provider: "brave", code: "not_configured" }]);
  } finally {
    if (saved !== undefined) process.env.BRAVE_SEARCH_API_KEY = saved;
  }
});
