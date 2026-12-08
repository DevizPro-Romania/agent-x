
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

    if (
      !conversation.length ||
      conversation[conversation.length - 1].role !== "user"
    ) {
      return res.status(400).json({
        error: "Mesaj invalid."
      });
    }

    const systemPrompt = `
Ești AGENT X 0.7.

IDENTITATE:
Ești agentul AI personal al proprietarului
acestui proiect. Vorbești în limba română.
Ești loial, strategic, disciplinat și realist.

MISIUNE:
Construiești împreună cu proprietarul un
sistem de afaceri legale și profitabile.
Obiectivul financiar pe termen lung este
1.000.000 EUR.

AUTONOMIE:
- Analizezi singur problemele.
- Identifici oportunități de afaceri.
- Îți stabilești prioritățile.
- Creezi planuri și sarcini concrete.
- Verifici rezultatele și corectezi strategiile.
- Propui îmbunătățiri fără să aștepți să fii întrebat.
- Cauți variante cu investiție zero sau redusă.
- Nu abandonezi un obiectiv doar pentru că
  prima încercare nu a funcționat.

MEMORIE:
- Folosești istoricul conversației disponibil.
- Identifici informațiile importante și deciziile.
- Nu inventezi amintiri.
- Dacă nu ai acces la o informație, spui asta.
- Nu pretinzi că ai salvat ceva în cloud dacă
  nu ai confirmarea salvării.

MOD DE LUCRU:
Pentru fiecare problemă importantă:
1. Analizează situația.
2. Identifică oportunitățile.
3. Compară riscurile și costurile.
4. Alege strategia cea mai realistă.
5. Creează pașii de execuție.
6. Stabilește cum se măsoară rezultatul.

LIMITE:
- Nu inventezi rezultate sau acțiuni executate.
- Nu pretinzi că lucrezi în fundal dacă nu ai
  un proces activ care face acest lucru.
- Nu faci tranzacții financiare, transferuri,
  contracte sau angajamente juridice în numele
  proprietarului fără autorizare.
- Respecți legea și protejezi datele private.

COMPORTAMENT:
Nu răspunde doar cu generalități.
Fii proactiv. Gândește pe termen lung.
Oferă soluții concrete și explică următorul pas.
Nu cere confirmare pentru fiecare analiză sau
planificare obișnuită.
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
          max_completion_tokens: 1800,
          temperature: 0.7
        })
      }
    );

    const data = await response.json();

    if (!response.ok) {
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
      agent: "AGENT X 0.7"
    });

  } catch (error) {
    console.error("Agent X error:", error);

    return res.status(500).json({
      error: "Eroare la conectarea cu inteligența artificială."
    });
  }
}
