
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

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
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

    return res.status(200).json({
      connected: true,
      balances: data.result
    });

  } catch (error) {
    return res.status(500).json({
      error: "Internal Kraken connection error"
    });
  }
}
