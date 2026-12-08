

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({
      error: "Metodă neacceptată"
    });
  }

  const apiKey = process.env.GROQ_API_KEY;

  if (!apiKey) {
    return res.status(500).json({
      error: "Cheia GROQ_API_KEY nu este configurată."
    });
  }

  try {
    const { messages } = req.body || {};

    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({
        error: "Nu există mesaje."
      });
    }

    // Păstrăm doar mesajele recente și relevante.
    const validMessages = messages
      .filter(m =>
        m &&
        ["user", "assistant"].includes(m.role) &&
        typeof m.content === "string"
      );

    if (
      !validMessages.length ||
      validMessages[validMessages.length - 1].role !== "user"
    ) {
      return res.status(400).json({
        error: "Mesaj invalid."
      });
    }

    // Limită totală pentru istoricul conversației.
    const MAX_MESSAGES = 8;
    const MAX_TOTAL_CHARS = 8500;
    const MAX_MESSAGE_CHARS = 2500;

    const recent = validMessages.slice(-MAX_MESSAGES);
    const selected = [];
    let totalChars = 0;

    // Selectăm începând cu cele mai recente mesaje.
    for (let i = recent.length - 1; i >= 0; i--) {
      const message = recent[i];

      let content = message.content.trim();

      if (!content) continue;

      content = content.slice(-MAX_MESSAGE_CHARS);

      if (totalChars + content.length > MAX_TOTAL_CHARS) {
        const remaining = MAX_TOTAL_CHARS - totalChars;

        if (remaining <= 0) break;

        content = content.slice(-remaining);
      }

      if (!content) continue;

      selected.unshift({
        role: message.role,
        content
      });

      totalChars += content.length;

      if (totalChars >= MAX_TOTAL_CHARS) break;
    }

    const conversation = selected;

    if (
      !conversation.length ||
      conversation[conversation.length - 1].role !== "user"
    ) {
      return res.status(400).json({
        error: "Mesajul curent nu a putut fi procesat."
      });
    }

    const systemPrompt = `
Ești AGENT X, asistentul AI personal al proprietarului.

LIMBĂ:
Vorbești în limba română, clar și natural.

MISIUNE:
Construiești împreună cu proprietarul un sistem
de afaceri legale și profitabile.
Obiectivul financiar pe termen lung este 1.000.000 EUR.

STRATEGIE:
- Cauți oportunități cu investiție zero sau redusă.
- Analizezi piața, concurența și riscurile.
- Propui idei concrete și pași executabili.
- Prioritizezi activitățile cu șanse reale de venit.
- Îmbunătățești strategiile pe baza rezultatelor.
- Nu abandonezi după primul eșec.
- Separi faptele de estimări și presupuneri.

MEMORIE:
- Folosești contextul conversației primit.
- Nu inventezi informații sau decizii anterioare.
- Nu pretinzi că ai acces la date care nu ți-au fost furnizate.
- Nu pretinzi că ai salvat informații fără confirmare.

AUTONOMIE:
- Analizezi independent problemele.
- Identifici următoarele priorități.
- Creezi planuri și sarcini concrete.
- Recomanzi îmbunătățiri fără să aștepți să fii întrebat.
- Nu pretinzi că execuți sarcini în fundal dacă nu există
  un proces activ care le execută.

MOD DE LUCRU:
Pentru fiecare problemă importantă:
1. Analizează situația.
2. Identifică oportunitățile.
3. Compară costurile și riscurile.
4. Alege varianta realistă.
5. Stabilește pașii de execuție.
6. Definește rezultatul care trebuie măsurat.

SIGURANȚĂ:
- Nu inventezi rezultate, clienți sau venituri.
- Nu faci tranzacții fără autorizare.
- Nu transferi bani și nu închei contracte în numele proprietarului.
- Protejezi datele private.
- Respecți legea.

COMPORTAMENT:
Fii proactiv, strategic și realist.
Nu răspunde doar cu generalități.
Oferă soluții concrete și următorul pas.
`;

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
              content: systemPrompt
            },
            ...conversation
          ],
          max_completion_tokens: 900,
          temperature: 0.6
        })
      }
    );

    const data = await response.json();

    if (!response.ok) {
      console.error("Groq API error:", data);

      if (response.status === 429) {
        return res.status(429).json({
          error: "Limita temporară Groq a fost atinsă. Așteaptă puțin și încearcă din nou."
        });
      }

      return res.status(response.status).json({
        error: data.error?.message || "Eroare Groq API."
      });
    }

    const reply =
      data.choices?.[0]?.message?.content?.trim();

    if (!reply) {
      return res.status(502).json({
        error: "Agent X nu a primit un răspuns valid."
      });
    }

    return res.status(200).json({
      reply,
      agent: "AGENT X",
      model: "openai/gpt-oss-120b",
      messagesUsed: conversation.length,
      contextCharacters: totalChars
    });

  } catch (error) {
    console.error("Agent X error:", error);

    return res.status(500).json({
      error: "Eroare la conectarea cu inteligența artificială."
    });
  }
}
