import admin from "firebase-admin";

function getFirebaseAdmin() {
  if (admin.apps.length) return admin.app();

  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;

  if (!raw) {
    throw new Error("Lipsește FIREBASE_SERVICE_ACCOUNT.");
  }

  const serviceAccount = JSON.parse(raw);

  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
  });

  return admin.app();
}

export default async function handler(req, res) {
  if (req.method !== "GET") {
    return res.status(405).json({
      error: "Metodă neacceptată."
    });
  }

  const apiKey = process.env.GROQ_API_KEY;

  const authorization = req.headers.authorization || "";
  const token = authorization.startsWith("Bearer ")
    ? authorization.slice(7)
    : "";

  if (!token) {
    return res.status(401).json({
      error: "Autentificare necesară."
    });
  }

  const checks = {};

  try {
    const app = getFirebaseAdmin();

    const decoded = await app.auth().verifyIdToken(token);

    checks.firebaseAdmin = {
      ok: true,
      message: "Firebase Admin funcționează."
    };

    checks.authentication = {
      ok: true,
      message: "Utilizator autentificat."
    };

    try {
      await app.firestore()
        .collection("agent_x_users")
        .doc(decoded.uid)
        .collection("private")
        .doc("workspace")
        .get();

      checks.firestore = {
        ok: true,
        message: "Firestore funcționează."
      };
    } catch (error) {
      checks.firestore = {
        ok: false,
        message: error.message
      };
    }

  } catch (error) {
    checks.firebaseAdmin = {
      ok: false,
      message: error.message
    };

    checks.authentication = {
      ok: false,
      message: "Verificarea Firebase nu a reușit."
    };
  }

  if (!apiKey) {
    checks.groq = {
      ok: false,
      message: "GROQ_API_KEY lipsește."
    };
  } else {
    try {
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
                role: "user",
                content: "Return exactly GROQ_OK"
              }
            ],
            max_completion_tokens: 30
          })
        }
      );

      if (!response.ok) {
        throw new Error("Groq HTTP " + response.status);
      }

      const data = await response.json();

      checks.groq = {
        ok: Boolean(data.choices?.[0]?.message?.content),
        message: "Groq API a răspuns."
      };

    } catch (error) {
      checks.groq = {
        ok: false,
        message: error.message
      };
    }
  }

  const operational = Object.values(checks).every(
    check => check.ok
  );

  return res.status(200).json({
    agent: "AGENT X",
    status: operational ? "operational" : "degraded",
    checkedAt: new Date().toISOString(),
    checks
  });
}
