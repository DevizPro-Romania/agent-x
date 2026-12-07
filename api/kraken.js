
import crypto from "node:crypto";

let lastNonce = 0n;

function createNonce() {
  const candidate =
    BigInt(Date.now()) * 1000n +
    BigInt(crypto.randomInt(0, 1000));

  lastNonce = candidate > lastNonce ? candidate : lastNonce + 1n;
  return lastNonce.toString();
}

function createSignature(path, body, secret) {
  const encoded = new URLSearchParams(body).toString();

  const hash = crypto
    .createHash("sha256")
    .update(body.nonce + encoded)
    .digest();

  return crypto
    .createHmac("sha512", Buffer.from(secret, "base64"))
    .update(Buffer.concat([Buffer.from(path), hash]))
    .digest("base64");
}

const pairs = {
  XBT: "XBTEUR",
  ETH: "ETHEUR",
  SOL: "SOLEUR",
  XRP: "XRPEUR",
  ADA: "ADAEUR",
  DOT: "DOTEUR",
  LTC: "LTCEUR",
  DOGE: "DOGEEUR",
  USDT: "USDTEUR",
  USDC: "USDCEUR",
  USD: "USDEUR",
  GBP: "GBPEUR",
  CHF: "CHFEUR"
};

function normalizeAsset(asset) {
  const map = {
    XXBT: "XBT",
    XBT: "XBT",
    XETH: "ETH",
    XXDG: "DOGE",
    XDG: "DOGE",
    ZUSD: "USD",
    ZEUR: "EUR"
  };

  return map[asset] || asset;
}

async function getEuroPrice(asset) {
  if (asset === "EUR") return 1;

  const pair = pairs[asset];
  if (!pair) return null;

  const response = await fetch(
    "https://api.kraken.com/0/public/Ticker?pair=" + pair
  );

  const data = await response.json();

  if (!response.ok || data.error?.length) return null;

  const ticker = Object.values(data.result || {})[0];
  return ticker ? Number(ticker.c[0]) : null;
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({
      error: "Method not allowed"
    });
  }

  const key = process.env.KRAKEN_API_KEY;
  const secret = process.env.KRAKEN_API_SECRET;

  if (!key || !secret) {
    return res.status(500).json({
      error: "Kraken API credentials missing"
    });
  }

  try {
    const path = "/0/private/Balance";
    const body = { nonce: createNonce() };

    const signature = createSignature(path, body, secret);

    const response = await fetch(
      "https://api.kraken.com" + path,
      {
        method: "POST",
        headers: {
          "API-Key": key,
          "API-Sign": signature,
          "Content-Type": "application/x-www-form-urlencoded"
        },
        body: new URLSearchParams(body).toString()
      }
    );

    const data = await response.json();

    if (!response.ok || data.error?.length) {
      return res.status(502).json({
        error: "Kraken balance request failed",
        details: data.error || []
      });
    }

    const balances = data.result || {};
    const portfolio = [];
    let totalEUR = 0;
    let pricedAssets = 0;

    for (const [originalAsset, rawAmount] of Object.entries(balances)) {
      const amount = Number(rawAmount);
      if (!Number.isFinite(amount) || amount <= 0) continue;

      const asset = normalizeAsset(originalAsset);
      const priceEUR = await getEuroPrice(asset);
      const valueEUR = priceEUR === null ? null : amount * priceEUR;

      if (valueEUR !== null) {
        totalEUR += valueEUR;
        pricedAssets++;
      }

      portfolio.push({
        asset,
        amount,
        priceEUR,
        valueEUR
      });
    }

    return res.status(200).json({
      connected: true,
      currency: "EUR",
      totalEUR: Number(totalEUR.toFixed(2)),
      pricedAssets,
      assets: portfolio
    });

  } catch (error) {
    return res.status(500).json({
      error: "Internal Kraken connection error"
    });
  }
}
