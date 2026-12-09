
import admin from "firebase-admin";

// ==========================================
// 1. FIREBASE ADMIN
// ==========================================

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

// ==========================================
// 2. GROQ AI
// ==========================================

async function askGroq(apiKey, prompt) {
  const response = await fetch(
    "https://api.groq.com/openai/v1/chat/completions",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model: "openai/gpt-oss-120b",
        messages: [
          {
            role: "system",
            content: `
Ești AGENT X, manager AI pentru dezvoltarea unei afaceri.

Vorbești exclusiv în limba română.
Nu inventezi clienți, venituri, statistici sau rezultate.
Nu pretinzi că ai executat acțiuni externe.
Nu faci plăți și nu semnezi contracte.
Nu recomanzi cheltuieli fără justificare.
Separi faptele de estimări.

Răspunzi exclusiv cu JSON valid, fără Markdown.

Structură obligatorie:
{
  "report": "Raportul zilnic",
  "tasks": [
    {
      "title": "Titlul sarcinii",
      "description": "Descriere concretă",
      "objective": "Obiectivul asociat",
      "priority": "high",
      "expectedResult": "Rezultatul așteptat"
    }
  ]
}

Maximum 3 sarcini.
Prioritatea: high, medium sau low.
Dacă nu există sarcini noi justificate, returnează tasks: [].
Nu duplica sarcinile existente.
`
          },
          {
            role: "user",
            content: prompt
          }
        ],
        max_completion_tokens: 8192,
        reasoning_effort: "low"
      })
    }
  );

  const raw = await response.text();

  let data;

  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error("Groq a returnat un răspuns invalid.");
  }

  if (!response.ok) {
    throw new Error(
      data.error?.message || `Eroare Groq: ${response.status}`
    );
  }

  const choice = data.choices?.[0];
  const content = choice?.message?.content?.trim();

  if (!content) {
    throw new Error(
      `Groq nu a returnat text. finish_reason: ${choice?.finish_reason || "necunoscut"}`
    );
  }

  let result;

  try {
    result = JSON.parse(content);
  } catch {
    const start = content.indexOf("{");
    const end = content.lastIndexOf("}");

    if (start === -1 || end <= start) {
      throw new Error("AI nu a returnat JSON valid.");
    }

    result = JSON.parse(content.slice(start, end + 1));
  }

  if (
    typeof result.report !== "string" ||
    !Array.isArray(result.tasks)
  ) {
    throw new Error("Structura răspunsului AI este invalidă.");
  }

  return result;
}

// ==========================================
// 3. VALIDAREA SARCINILOR
// ==========================================

function validateTasks(tasks) {
  if (!Array.isArray(tasks)) {
    throw new Error("Lista de sarcini AI este invalidă.");
  }

  const priorities = ["high", "medium", "low"];

  return tasks.slice(0, 3).map((task, index) => {
    const title = String(task.title || "").trim();
    const description = String(task.description || "").trim();

    if (!title || !description) {
      throw new Error(
        `Sarcina ${index + 1} nu are titlu sau descriere.`
      );
    }

    return {
      title: title.slice(0, 200),
      description: description.slice(0, 1500),
      objective: String(task.objective || "").slice(0, 500),
      priority: priorities.includes(task.priority)
        ? task.priority
        : "medium",
      expectedResult: String(
        task.expectedResult || ""
      ).slice(0, 1000)
    };
  });
}

function normalizeTitle(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

// ==========================================
// 4. AGENTUL ZILNIC
// ==========================================

async function runDailyAgent(app, uid, apiKey) {
  const db = app.firestore();

  const workspaceRef = db
    .collection("agent_x_users")
    .doc(uid)
    .collection("private")
    .doc("workspace");

  const dateKey = new Date().toISOString().slice(0, 10);

  const runRef = workspaceRef
    .collection("automation_runs")
    .doc(dateKey);

  // Protecție împotriva rulărilor duplicate.
  // O rulare blocată de peste 30 de minute poate fi reluată.

  const lock = await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(runRef);

    if (snapshot.exists) {
      const previous = snapshot.data();

      if (previous.status === "completed") {
        return { skipped: true };
      }

      if (previous.status === "running") {
        const startedAt = Number(previous.startedAtMs || 0);
        const age = Date.now() - startedAt;

        if (startedAt && age < 30 * 60 * 1000) {
          return { skipped: true };
        }
      }
    }

    transaction.set(runRef, {
      status: "running",
      date: dateKey,
      startedAtMs: Date.now(),
      startedAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });

    return { skipped: false };
  });

  if (lock.skipped) {
    return {
      uid,
      status: "skipped",
      reason: "Automatizarea zilei a fost deja executată sau este în curs."
    };
  }

  try {
    // CITIRE WORKSPACE

    const workspaceSnapshot = await workspaceRef.get();

    const workspace = workspaceSnapshot.exists
      ? workspaceSnapshot.data()
      : {};

    // MEMORIE

    const memory =
      typeof workspace.memorySummary === "string"
        ? workspace.memorySummary.slice(0, 2500)
        : "Nu există memorySummary salvat în workspace.";

    // SARCINILE DIN INTERFAȚA 0.7

    const interfaceTasks = Array.isArray(workspace.tasks)
      ? workspace.tasks
      : [];

    const pendingInterfaceTasks = interfaceTasks
      .filter(task => task && task.done !== true)
      .slice(0, 30);

    // OBIECTIVE ACTIVE

    const goalsSnapshot = await workspaceRef
      .collection("goals")
      .where("status", "==", "active")
      .limit(30)
      .get();

    const goals = goalsSnapshot.docs.map(doc => ({
      id: doc.id,
      ...doc.data()
    }));

    // SARCINI DIN COLECȚIA AGENT_TASKS

    const agentTasksSnapshot = await workspaceRef
      .collection("agent_tasks")
      .where("status", "in", ["planned", "in_progress"])
      .limit(30)
      .get();

    const agentTasks = agentTasksSnapshot.docs.map(doc => ({
      id: doc.id,
      ...doc.data()
    }));

    const goalsText = goals.length
      ? goals.map(goal =>
          `- ${goal.title || "Obiectiv fără titlu"} | Progres: ${goal.progress || 0}% | Note: ${goal.notes || ""}`
        ).join("\n")
      : "Nu există obiective active în colecția goals.";

    const interfaceTasksText = pendingInterfaceTasks.length
      ? pendingInterfaceTasks.map(task =>
          `- ${task.text || task.title || "Sarcină"}`
        ).join("\n")
      : "Nu există sarcini neterminate în interfață.";

    const agentTasksText = agentTasks.length
      ? agentTasks.map(task =>
          `- ${task.title} | Stare: ${task.status} | Prioritate: ${task.priority}`
        ).join("\n")
      : "Nu există sarcini active în agent_tasks.";

    // PROMPT AI

    const prompt = `
Data: ${dateKey}

OBIECTIVUL PRINCIPAL:
Dezvoltarea unei afaceri legal, fără investiție inițială.

ȚINTA FINANCIARĂ PE TERMEN LUNG:
1.000.000 EUR.
Aceasta este o țintă, nu un venit realizat.

MEMORIA AGENTULUI:
${memory}

OBIECTIVE ACTIVE:
${goalsText}

SARCINI EXISTENTE ÎN INTERFAȚA AGENT X:
${interfaceTasksText}

SARCINI EXISTENTE ÎN CLOUD:
${agentTasksText}

MISIUNE:

1. Analizează obiectivul principal și memoria.
2. Verifică toate sarcinile neterminate.
3. Identifică următorul pas realist pentru dezvoltarea afacerii.
4. Nu crea sarcini duplicate.
5. Creează maximum 3 sarcini noi.
6. Dacă nu există o sarcină justificată, returnează tasks: [].
7. Nu considera sarcinile terminate fără confirmare.
8. Nu inventa clienți, contracte sau venituri.
9. Nu efectua plăți, nu semna contracte și nu contacta persoane.
10. Nu presupune că ai acces la servicii neconectate.

Raportul trebuie să includă:
- Situația obiectivelor.
- Sarcinile existente.
- Prioritatea principală.
- Pașii recomandați.
- Resursele lipsă.
- Riscurile.
- Recomandarea pentru dezvoltarea afacerii.

Returnează JSON-ul cerut.
`;

    const aiResult = await askGroq(apiKey, prompt);

    const proposedTasks = validateTasks(aiResult.tasks);

    // ELIMINARE DUPLICATE EVIDENTE

    const existingTitles = new Set([
      ...pendingInterfaceTasks.map(task =>
        normalizeTitle(task.text || task.title)
      ),
      ...agentTasks.map(task =>
        normalizeTitle(task.title)
      )
    ]);

    const newTasks = proposedTasks.filter(task => {
      const title = normalizeTitle(task.title);

      if (existingTitles.has(title)) {
        return false;
      }

      existingTitles.add(title);
      return true;
    });

    const now = new Date().toISOString();

    // PREGĂTIRE SARCINI PENTRU INTERFAȚA 0.7

    const interfaceTasksToSave = newTasks.map(task => ({
      text: task.title,
      done: false,
      description: task.description,
      objective: task.objective,
      priority: task.priority,
      expectedResult: task.expectedResult,
      source: "daily_agent",
      createdAt: now
    }));

    // SALVARE ÎN FIRESTORE

    const batch = db.batch();

    newTasks.forEach((task, index) => {
      const taskRef = workspaceRef
        .collection("agent_tasks")
        .doc(`${dateKey}_${index + 1}`);

      batch.set(taskRef, {
        ...task,
        status: "planned",
        source: "daily_agent",
        date: dateKey,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      });
    });

    // Adăugăm sarcinile și în workspace.tasks,
    // pentru ca interfața existentă să le poată afișa.

    if (interfaceTasksToSave.length) {
      batch.set(workspaceRef, {
        tasks: admin.firestore.FieldValue.arrayUnion(
          ...interfaceTasksToSave
        )
      }, { merge: true });
    }

    // RAPORT ZILNIC

    const reportRef = workspaceRef
      .collection("daily_reports")
      .doc(dateKey);

    batch.set(reportRef, {
      date: dateKey,
      report: aiResult.report.slice(0, 12000),
      goalsCount: goals.length,
      pendingInterfaceTasksCount: pendingInterfaceTasks.length,
      pendingAgentTasksCount: agentTasks.length,
      tasksCreated: newTasks.length,
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    });

    // JURNAL ACTIVITATE

    const activityRef = workspaceRef
      .collection("activity_log")
      .doc();

    batch.set(activityRef, {
      type: "automatic_daily_execution_plan",
      date: dateKey,
      goalsCount: goals.length,
      tasksCreated: newTasks.length,
      pendingTasksCount:
        pendingInterfaceTasks.length + agentTasks.length,
      result: aiResult.report.slice(0, 1800),
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    });

    await batch.commit();

    // CONFIRMARE RULARE

    await runRef.set({
      status: "completed",
      date: dateKey,
      goalsCount: goals.length,
      tasksCreated: newTasks.length,
      completedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });

    return {
      uid,
      status: "completed",
      date: dateKey,
      goalsCount: goals.length,
      pendingTasksCount:
        pendingInterfaceTasks.length + agentTasks.length,
      tasksCreated: newTasks.length
    };

  } catch (error) {
    await runRef.set({
      status: "failed",
      date: dateKey,
      error: String(error.message || error).slice(0, 1500),
      failedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });

    throw error;
  }
}

// ==========================================
// 5. ENDPOINT CRON
// ==========================================

export default async function handler(req, res) {
  if (req.method !== "GET") {
    return res.status(405).json({
      error: "Metodă neacceptată."
    });
  }

  const secret = process.env.CRON_SECRET;

  if (
    !secret ||
    req.headers.authorization !== `Bearer ${secret}`
  ) {
    return res.status(401).json({
      error: "Acces neautorizat."
    });
  }

  const apiKey = process.env.GROQ_API_KEY;
  const uid = process.env.AGENT_X_OWNER_UID;

  if (!apiKey || !uid) {
    return res.status(500).json({
      error: "Lipsesc GROQ_API_KEY sau AGENT_X_OWNER_UID."
    });
  }

  try {
    const app = getFirebaseAdmin();

    const result = await runDailyAgent(app, uid, apiKey);

    return res.status(200).json({
      ok: true,
      agent: "AGENT X",
      version: "0.8",
      task: "daily_execution_planner",
      result
    });

  } catch (error) {
    console.error("AGENT X CRON ERROR:", error);

    return res.status(500).json({
      ok: false,
      error: "Automatizarea nu a putut fi executată.",
      details: error.message
    });
  }
}
