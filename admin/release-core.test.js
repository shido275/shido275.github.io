/* Pure-function checks for release distribution, pricing and purchase metadata.
   Run: node admin/release-core.test.js */
const assert = require("assert");
const path = require("path");
const R = require(path.join(__dirname, "..", "release-core.js"));

let pass = 0;
const fails = [];
function test(name, fn) {
    try {
        fn();
        pass += 1;
        console.log(`  ok - ${name}`);
    } catch (error) {
        fails.push(`${name}: ${error.message}`);
        console.log(`  FAIL - ${name}\n      ${error.message}`);
    }
}

const entry = (extra) => Object.assign({
    title: "BÅÑKKRØLLL",
    artist: "X/i\\D",
    album: "STÜÑTĪN SZN",
    category: "Albums and Mixtapes",
    audioUrl: "Music/Albums and Mixtapes/STÜÑTĪN SZN/BÅÑKKRØLLL.wav",
    coverUrl: "Music/Albums and Mixtapes/STÜÑTĪN SZN/cover.jpg",
    path: "Music/Albums and Mixtapes/STÜÑTĪN SZN/BÅÑKKRØLLL.wav",
    date: "2026-08-01",
    year: "2026",
    trackNumber: 3
}, extra || {});

test("four modes, each with the label the dashboard shows", () => {
    assert.deepEqual(R.MODES.map(mode => mode.id), ["downloadable", "paid", "exclusive", "stream"]);
    assert.deepEqual(R.MODES.map(mode => mode.label), ["Downloadable", "Paid", "Exclusive", "Stream Only"]);
    assert.equal(R.modeLabel("paid"), "Paid");
    assert.equal(R.modeLabel("nonsense"), "Stream Only");
});

test("an unknown or missing mode falls back to stream only", () => {
    assert.equal(R.normalizeMode(undefined), "stream");
    assert.equal(R.normalizeMode(""), "stream");
    assert.equal(R.normalizeMode("PAID"), "paid");
    assert.equal(R.normalizeMode("download"), "stream");
    assert.equal(R.allowsDownload("stream"), false);
    assert.equal(R.allowsDownload("downloadable"), true);
    assert.equal(R.allowsDownload("exclusive"), true);
    assert.equal(R.requiresPayment("paid"), true);
    assert.equal(R.isUnlisted("exclusive"), true);
});

test("fixed prices: 2.99 a song, 6.99 an EP, 13.99 an album, mixtape or compilation", () => {
    assert.equal(R.trackPrice(), 299);
    assert.equal(R.releasePrice("Singles"), 299);
    assert.equal(R.releasePrice("EPs"), 699);
    assert.equal(R.releasePrice("Albums and Mixtapes"), 1399);
    assert.equal(R.releasePrice("Compilations"), 1399);
    assert.equal(R.money(299), "$2.99");
    assert.equal(R.money(699), "$6.99");
    assert.equal(R.money(1399), "$13.99");
    assert.equal(R.priceLabel("EPs"), "$6.99");
});

test("badges read the way they should on a card", () => {
    assert.deepEqual(R.badge("downloadable"), { id: "downloadable", text: "Free download", tone: "free" });
    assert.deepEqual(R.badge("paid", { category: "EPs" }), { id: "paid", text: "Buy $6.99", tone: "paid" });
    assert.deepEqual(R.badge("exclusive"), { id: "exclusive", text: "Exclusive", tone: "exclusive" });
    assert.deepEqual(R.badge("stream"), { id: "stream", text: "Stream only", tone: "stream" });
});

test("one song hands over the file, several become one ZIP", () => {
    assert.equal(R.deliversZip(1), false);
    assert.equal(R.deliversZip(4), true);
    assert.equal(R.zipName("STÜÑTĪN SZN"), "STUNTIN SZN.zip");
    const plan = R.zipPlan([
        entry({ title: "BÅÑKKRØLLL", trackNumber: 3 }),
        entry({ title: "BÊTTR DÅYZZ (feat. T Swerve)", trackNumber: 1, audioUrl: "x/y.mp3" })
    ], "STÜÑTĪN SZN");
    assert.deepEqual(plan.map(item => item.name), [
        "STUNTIN SZN/03 - BANKKROLLL.wav",
        "STUNTIN SZN/01 - BETTR DAYZZ (feat. T Swerve).mp3"
    ]);
});

test("a ZIP plan drops rows that have no file to fetch", () => {
    assert.deepEqual(R.zipPlan([{ title: "Ghost", trackNumber: 1 }], "R"), []);
});

test("access tokens are URL safe and long enough to be a secret", () => {
    const token = R.randomToken();
    assert.equal(token.length, R.ACCESS_LENGTH);
    assert.ok(/^[A-Za-z0-9]+$/.test(token));
    assert.ok(R.isAccessToken(token));
    assert.equal(R.isAccessToken("short"), false);
    const fixed = R.randomToken(8, () => 0);
    assert.equal(fixed, "AAAAAAAA");
    assert.equal(R.shareUrl("https://shido275.github.io/", token), `https://shido275.github.io/?r=${token}`);
    assert.equal(R.shareUrl("https://shido275.github.io", "bad token"), "");
});

test("metaFor keeps only what the chosen mode needs", () => {
    const paid = R.metaFor({ distribution: "paid", category: "EPs" });
    assert.deepEqual(paid, { distribution: "paid", price: 699, trackPrice: 299 });

    const switched = R.metaFor({ distribution: "stream", paymentUrl: "https://buy.stripe.com/x", price: 699, access: "abcdefgh" });
    assert.deepEqual(switched, { distribution: "stream" });

    const exclusive = R.metaFor({ distribution: "exclusive", access: "Kp7Qm2Rt9Zxa" });
    assert.deepEqual(exclusive, { distribution: "exclusive", access: "Kp7Qm2Rt9Zxa" });

    const generated = R.metaFor({ distribution: "exclusive" });
    assert.ok(R.isAccessToken(generated.access));
});

test("a paid link survives into the metadata, a broken one does not", () => {
    const withLink = R.metaFor({ distribution: "paid", category: "Singles", paymentUrl: "https://buy.stripe.com/test_abc123" });
    assert.equal(withLink.paymentUrl, "https://buy.stripe.com/test_abc123");
    const without = R.metaFor({ distribution: "paid", category: "Singles" });
    assert.equal(Object.prototype.hasOwnProperty.call(without, "paymentUrl"), false);
});

test("applyToEntries stamps the mode on every track", () => {
    const paid = R.applyToEntries([entry(), entry({ path: "Music/Albums and Mixtapes/STÜÑTĪN SZN/b.wav" })], {
        distribution: "paid",
        price: 1399,
        paymentUrl: "https://buy.stripe.com/test_abc123"
    });
    assert.equal(paid.length, 2);
    assert.ok(paid.every(item => item.distribution === "paid"));
    assert.ok(paid.every(item => item.price === 1399));
    assert.ok(paid.every(item => item.paymentUrl === "https://buy.stripe.com/test_abc123"));

    const stream = R.applyToEntries([entry({ distribution: "paid", price: 1399 })], { distribution: "stream" });
    assert.deepEqual(Object.keys(stream[0]).filter(key => key === "price" || key === "paymentUrl"), []);
    assert.equal(stream[0].distribution, "stream");
});

test("foldReleases hides unlisted releases unless asked for them", () => {
    const rows = [
        entry({ distribution: "paid", price: 1399 }),
        entry({ path: "Music/Albums and Mixtapes/STÜÑTĪN SZN/b.wav", distribution: "paid", price: 1399 }),
        entry({ path: "Music/Singles/4LLR1Z3/4LLR1Z3.wav", category: "Singles", album: "4LLR1Z3", distribution: "exclusive", access: "Kp7Qm2Rt9Zxa" })
    ];
    const publicReleases = R.foldReleases(rows);
    assert.equal(publicReleases.length, 1);
    assert.equal(publicReleases[0].title, "STÜÑTĪN SZN");
    assert.equal(publicReleases[0].tracks.length, 2);
    assert.equal(publicReleases[0].distribution, "paid");

    const all = R.foldReleases(rows, { includeUnlisted: true });
    assert.equal(all.length, 2);
    const unlisted = all.find(item => item.distribution === "exclusive");
    assert.equal(R.matchesAccess(unlisted, "Kp7Qm2Rt9Zxa"), true);
    assert.equal(R.matchesAccess(unlisted, "Kp7Qm2Rt9Zxb"), false);
    assert.equal(R.matchesAccess(unlisted, ""), false);
});

test("foldReleases treats a release whose tracks disagree as the wider mode", () => {
    const rows = [
        entry({ distribution: "stream" }),
        entry({ path: "Music/Albums and Mixtapes/STÜÑTĪN SZN/b.wav", distribution: "paid", price: 1399 })
    ];
    const [release] = R.foldReleases(rows);
    assert.equal(release.distribution, "paid");
    assert.equal(release.price, 1399);
});

test("paid products: the release at its typed price, songs at 2.99", () => {
    const singles = R.productsFor({ title: "4LLR1Z3", category: "Singles", price: 299 }, [{ title: "4LLR1Z3" }]);
    assert.deepEqual(singles.map(item => [item.kind, item.cents]), [["release", 299]]);

    const album = R.productsFor({ title: "STÜÑTĪN SZN", category: "Albums and Mixtapes", price: 1399 }, [
        { title: "BÅÑKKRØLLL" },
        { title: "BÊTTR DÅYZZ" }
    ]);
    assert.deepEqual(album.map(item => [item.kind, item.cents]), [["release", 1399], ["track", 299], ["track", 299]]);
    assert.equal(album[0].name, "STÜÑTĪN SZN - full release");
    assert.equal(album[1].name, "BÅÑKKRØLLL - single song");
});

test("payment link body carries the price, the release and the redirect", () => {
    const body = R.paymentLinkBody(
        { key: "release", cents: 699, name: "The JailBreakk - full release" },
        { title: "The JailBreakk", category: "EPs" },
        "https://shido275.github.io/purchase.html?release=The-JailBreakk&s={CHECKOUT_SESSION_ID}"
    );
    const params = new URLSearchParams(body);
    assert.equal(params.get("line_items[0][price_data][currency]"), "usd");
    assert.equal(params.get("line_items[0][price_data][unit_amount]"), "699");
    assert.equal(params.get("line_items[0][price_data][product_data][name]"), "The JailBreakk - full release");
    assert.equal(params.get("metadata[release]"), "The JailBreakk");
    assert.equal(params.get("metadata[product]"), "release");
    assert.equal(params.get("after_completion[type]"), "redirect");
    assert.equal(params.get("after_completion[redirect][url]"), "https://shido275.github.io/purchase.html?release=The-JailBreakk&s={CHECKOUT_SESSION_ID}");
    assert.throws(() => R.paymentLinkBody({ cents: 0 }, { title: "x" }), /price/i);
});

test("per-song links are kept by track number and junk is dropped", () => {
    const meta = R.metaFor({
        distribution: "paid",
        category: "Albums and Mixtapes",
        paymentUrl: "https://buy.stripe.com/test_full123",
        trackPaymentUrls: {
            "track-1": "https://buy.stripe.com/test_one123",
            "track-2": "https://example.com/not-stripe",
            "track-3": ""
        }
    });
    assert.equal(meta.paymentUrl, "https://buy.stripe.com/test_full123");
    assert.deepEqual(meta.trackPaymentUrls, { "track-1": "https://buy.stripe.com/test_one123" });
});

test("each track carries its own link, keyed by track number", () => {
    const stamped = R.applyToEntries(
        [entry({ trackNumber: 1 }), entry({ trackNumber: 2, path: "Music/Albums and Mixtapes/STÜÑTĪN SZN/b.wav" })],
        { distribution: "paid", price: 1399, trackPaymentUrls: { "track-2": "https://buy.stripe.com/test_two123" } }
    );
    assert.equal(stamped[0].trackPaymentUrl, undefined);
    assert.equal(stamped[1].trackPaymentUrl, "https://buy.stripe.com/test_two123");
});

test("only real Stripe payment links are accepted", () => {
    assert.equal(R.isPaymentLink("https://buy.stripe.com/test_abc123"), true);
    assert.equal(R.isPaymentLink("https://buy.stripe.com/live_abc123"), true);
    assert.equal(R.isPaymentLink("https://stripe.com/test_abc123"), false);
    assert.deepEqual(R.parsePaymentLink({ id: "plink_1", url: "https://buy.stripe.com/test_abc123" }), {
        id: "plink_1", url: "https://buy.stripe.com/test_abc123", active: true
    });
    assert.throws(() => R.parsePaymentLink({ url: "https://example.com/x" }), /payment link/i);
});

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
    fails.forEach(failure => console.log(`  - ${failure}`));
    process.exit(1);
}
