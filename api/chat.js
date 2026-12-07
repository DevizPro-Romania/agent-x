export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Metodă neacceptată" });
  }

  const apiKey = process.env.OPENAI_API_KEY;

  if (!apiKey) {
    return res.status(500).json({
      error: "Cheia AI nu este configurată pe server."
    });
  }

  try {
    const { message } = req.body || {};

    if (!message || typeof message !== "string" || message.length > 4000) {
      return res.status(400).json({ error: "Mesaj invalid." });
    }

    const response = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model: "gpt-6-luna",
        instructions: "Ești Agent X, asistentul privat al proprietarului. Răspunzi în română, direct și practic. Analizezi oportunități legale de afaceri, estimezi costuri și riscuri și nu pretinzi că ai executat acțiuni pe care nu le-ai făcut.",
        input: message
      })
    });

    const data = await response.json();

    if (!response.ok) {
      return res.status(response.status).json({
        error: data.error?.message || "Eroare la serviciul AI."
      });
    }

    return res.status(200).json({
      reply: data.output_text || "Nu am primit un răspuns."
    });
  } catch (error) {
    return res.status(500).json({ error: "Eroare internă." });
  }
}
