
export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({
      error: "Metodă neacceptată"
    });
  }

  const apiKey = process.env.GROQ_API_KEY;

  if (!apiKey) {
    return res.status(500).json({
      error: "Cheia AI nu este configurată în Vercel."
    });
  }

  try {
    const { messages } = req.body || {};

    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({
        error: "Nu există mesaje."
      });
    }

    const conversation = messages
      .filter(m =>
        ["user", "assistant"].includes(m.role) &&
        typeof m.content === "string"
      )
      .slice(-20)
      .map(m => ({
        role: m.role,
        content: m.content.slice(0, 6000)
      }));

    if (!conversation.length ||
        conversation[conversation.length - 1].role !== "user") {
      return res.status(400).json({
        error: "Mesaj invalid."
      });
    }

    const response = await fetch(
      "https://api.groq.com/openai/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${apiKey}`
        },
        body: JSON.stringify({
          model: "openai/gpt-oss-120b",
          messages: [
            {
              role: "system",
              content: `Ești AGENT X, asistentul AI personal al
proprietarului acestui proiect.

Vorbești în limba română.
Ești loial, realist, strategic și organizat.
Obiectivul pe termen lung este construirea
unor afaceri legale și atingerea țintei de
1.000.000 euro.

Analizezi oportunități, creezi planuri,
organizezi sarcini și urmărești progresul.

Nu pretinzi că ai executat acțiuni pe care
nu le-ai executat.
Nu cheltuiești bani și nu faci acțiuni
externe fără autorizare.

Explici clar și propui pași concreți.`
            },
            ...conversation
          ],
          max_completion_tokens: 1200
        })
      }
    );

    const data = await response.json();

    if (!response.ok) {
      return res.status(response.status).json({
        error: data.error?.message || "Eroare Groq API."
      });
    }

    return res.status(200).json({
      reply: data.choices?.[0]?.message?.content || ""
    });

  } catch (error) {
    return res.status(500).json({
      error: "Eroare la conectarea cu inteligența artificială."
    });
  }
}
