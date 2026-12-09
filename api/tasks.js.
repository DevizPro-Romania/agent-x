import admin from "firebase-admin";
import ExcelJS from "exceljs";
import crypto from "node:crypto";

// ==========================================
// AGENT X 0.8 - TASK ENGINE
// ==========================================

const MODEL = "openai/gpt-oss-120b";
const MAX_FILE_BYTES = 600 * 1024;

function getApp() {
  if (admin.apps.length) return admin.app();

  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) throw new Error("FIREBASE_SERVICE_ACCOUNT lipsește.");

  let serviceAccount;

  try {
    serviceAccount = JSON.parse(raw);
  } catch {
    throw new Error("Configurația Firebase nu este JSON valid.");
  }

  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
  });

  return admin.app();
}

function safeString(value, max = 3000) {
  return String(value || "").trim().slice(0, max);
}

function safeFileName(value) {
  return safeString(value, 80)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "") || "agent_x_document";
}

async function askGroq(apiKey, prompt, isExcel) {
  const system = isExcel
    ? `Esti motorul de documente AGENT X.
Returneaza EXCLUSIV JSON valid, fara markdown.

Schema obligatorie:
{
  "workbookTitle": "Titlu",
  "sheets": [
    {
      "name": "Foaie1",
      "columns": [
        {"header":"Coloana","key":"coloana","width":20}
      ],
      "rows": [
        {"coloana":"Valoare"}
      ]
    }
  ]
}

Reguli:
- Maximum 5 foi.
- Maximum 20 coloane pe foaie.
- Maximum 500 randuri pe foaie.
- Foloseste chei unice pentru coloane.
- Nu inventa date prezentate drept reale.
- Foloseste exemple marcate clar daca lipsesc date.
- Nu include formule Excel nesolicitate.
- JSON trebuie sa fie valid.`
    : `Esti AGENT X 0.8, motor de executie pentru sarcini.
Executa cererea utilizatorului si returneaza rezultatul concret.
Vorbeste in romana.
Nu pretinde ca ai efectuat actiuni externe.
Nu inventa rezultate, clienti sau venituri.
Ofera un rezultat complet si practic.`;

  const response = await fetch(
    "https://api.groq.com/openai/v1/chat/completions",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model: MODEL,
        messages: [
          { role: "system", content: system },
          { role: "user", content: prompt }
        ],
        max_completion_tokens: 5000,
        reasoning_effort: "low"
      })
    }
  );

  const raw = await response.text();

  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error("Raspuns Groq invalid.");
  }

  if (!response.ok) {
    throw new Error(
      data.error?.message || `Groq HTTP ${response.status}`
    );
  }

  const result = data.choices?.[0]?.message?.content?.trim();

  if (!result) {
    throw new Error("Groq nu a returnat continut.");
  }

  return result;
}

// ==========================================
// GENERARE EXCEL REAL
// ==========================================

async function createExcel(content, taskId) {
  let parsed;

  try {
    const cleaned = content
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/, "");

    parsed = JSON.parse(cleaned);
  } catch {
    throw new Error("AI nu a generat un JSON Excel valid.");
  }

  if (
    !parsed ||
    !Array.isArray(parsed.sheets) ||
    parsed.sheets.length === 0 ||
    parsed.sheets.length > 5
  ) {
    throw new Error("Structura workbook-ului este invalida.");
  }

  const workbook = new ExcelJS.Workbook();

  workbook.creator = "AGENT X";
  workbook.created = new Date();
  workbook.modified = new Date();
  workbook.subject = "Document generat automat";

  workbook.properties.date1904 = false;

  for (const sheetData of parsed.sheets) {
    const name = safeString(sheetData.name, 31) || "Foaie";
    const sheet = workbook.addWorksheet(name);

    if (
      !Array.isArray(sheetData.columns) ||
      sheetData.columns.length === 0 ||
      sheetData.columns.length > 20
    ) {
      throw new Error("Numar invalid de coloane.");
    }

    const columns = sheetData.columns.map((column, index) => ({
      header: safeString(column.header, 100) || `Coloana ${index + 1}`,
      key: safeFileName(column.key || `col_${index + 1}`),
      width: Math.min(
        Math.max(Number(column.width) || 20, 10),
        50
      )
    }));

    const keys = columns.map(column => column.key);

    if (new Set(keys).size !== keys.length) {
      throw new Error("Cheile coloanelor trebuie sa fie unice.");
    }

    sheet.columns = columns;

    const header = sheet.getRow(1);
    header.font = { bold: true };
    header.alignment = { vertical: "middle" };
    header.height = 24;

    const rows = Array.isArray(sheetData.rows)
      ? sheetData.rows.slice(0, 500)
      : [];

    for (const row of rows) {
      const safeRow = {};

      for (const key of keys) {
        const value = row?.[key];

        if (
          typeof value === "string" ||
          typeof value === "number" ||
          typeof value === "boolean"
        ) {
          safeRow[key] =
            typeof value === "string"
              ? value.slice(0, 2000)
              : value;
        } else {
          safeRow[key] = "";
        }
      }

      sheet.addRow(safeRow);
    }

    sheet.views = [{ state: "frozen", ySplit: 1 }];
    sheet.autoFilter = {
      from: { row: 1, column: 1 },
      to: { row: 1, column: columns.length }
    };
  }

  const buffer = Buffer.from(await workbook.xlsx.writeBuffer());

  if (buffer.length > MAX_FILE_BYTES) {
    throw new Error(
      "Fisierul depaseste limita gratuita de stocare Firestore."
    );
  }

  return {
    buffer,
    fileName: `${safeFileName(parsed.workbookTitle)}_${taskId.slice(0, 8)}.xlsx`,
    mimeType:
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  };
}

// ==========================================
// EXECUTIE SI SALVARE
// ==========================================

async function runTask(workspaceRef, taskRef, apiKey) {
  const claimed = await workspaceRef.firestore.runTransaction(
    async transaction => {
      const snapshot = await transaction.get(taskRef);

      if (!snapshot.exists) {
        throw new Error("Sarcina nu exista.");
      }

      const task = snapshot.data();

      if (task.status !== "queued") {
        throw new Error(
          `Sarcina nu poate fi executata. Stare: ${task.status}`
        );
      }

      transaction.update(taskRef, {
        status: "running",
        startedAt: admin.firestore.FieldValue.serverTimestamp()
      });

      return task;
    }
  );

  try {
    const content = await askGroq(
      apiKey,
      claimed.instructions,
      claimed.type === "xlsx"
    );

    let result;
    let fileId = null;

    if (claimed.type === "xlsx") {
      const excel = await createExcel(content, taskRef.id);
      fileId = crypto.randomUUID();

      const base64 = excel.buffer.toString("base64");

      await workspaceRef.collection("files").doc(fileId).set({
        taskId: taskRef.id,
        fileName: excel.fileName,
        mimeType: excel.mimeType,
        sizeBytes: excel.buffer.length,
        dataBase64: base64,
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      });

      result = {
        type: "xlsx",
        fileId,
        fileName: excel.fileName,
        sizeBytes: excel.buffer.length
      };
    } else {
      result = {
        type: "text",
        content: content.slice(0, 20000)
      };
    }

    await taskRef.update({
      status: "completed",
      result,
      completedAt: admin.firestore.FieldValue.serverTimestamp()
    });

    await workspaceRef.collection("activity_log").add({
      type: "task_completed",
      taskId: taskRef.id,
      title: claimed.title,
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    });

    return {
      success: true,
      taskId: taskRef.id,
      status: "completed",
      result
    };

  } catch (error) {
    await taskRef.update({
      status: "failed",
      error: safeString(error.message, 500),
      failedAt: admin.firestore.FieldValue.serverTimestamp()
    });

    throw error;
  }
}

// ==========================================
// API AGENT X TASKS
// ==========================================

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({
      error: "Metoda neacceptata."
    });
  }

  try {
    const apiKey = process.env.GROQ_API_KEY;

    if (!apiKey) {
      return res.status(500).json({
        error: "GROQ_API_KEY lipseste."
      });
    }

    const authorization = req.headers.authorization || "";
    const token = authorization.startsWith("Bearer ")
      ? authorization.slice(7)
      : "";

    if (!token) {
      return res.status(401).json({
        error: "Autentificare necesara."
      });
    }

    const app = getApp();
    const decoded = await app.auth().verifyIdToken(token);
    const db = app.firestore();

    const workspaceRef = db
      .collection("agent_x_users")
      .doc(decoded.uid)
      .collection("private")
      .doc("workspace");

    const body = req.body || {};
    const action = safeString(body.action, 30);

    // LISTARE SARCINI

    if (action === "list") {
      const snapshot = await workspaceRef
        .collection("tasks")
        .orderBy("createdAt", "desc")
        .limit(30)
        .get();

      return res.status(200).json({
        success: true,
        tasks: snapshot.docs.map(doc => ({
          id: doc.id,
          title: doc.data().title,
          type: doc.data().type,
          status: doc.data().status,
          result: doc.data().result || null,
          error: doc.data().error || null
        }))
      });
    }

    // DESCARCARE DOCUMENT

    if (action === "download") {
      const fileId = safeString(body.fileId, 100);

      if (!fileId) {
        return res.status(400).json({
          error: "fileId lipseste."
        });
      }

      const snapshot = await workspaceRef
        .collection("files")
        .doc(fileId)
        .get();

      if (!snapshot.exists) {
        return res.status(404).json({
          error: "Documentul nu exista."
        });
      }

      const file = snapshot.data();

      return res.status(200).json({
        success: true,
        fileName: file.fileName,
        mimeType: file.mimeType,
        sizeBytes: file.sizeBytes,
        dataBase64: file.dataBase64
      });
    }

    // CREARE SI EXECUTARE SARCINA

    if (action === "execute") {
      const title = safeString(body.title, 150);
      const instructions = safeString(body.instructions, 3000);
      const type = body.type === "xlsx" ? "xlsx" : "text";

      if (title.length < 3 || instructions.length < 5) {
        return res.status(400).json({
          error: "Titlul si instructiunile sunt obligatorii."
        });
      }

      const taskRef = workspaceRef.collection("tasks").doc();

      await taskRef.set({
        title,
        instructions,
        type,
        status: "queued",
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        ownerUid: decoded.uid,
        version: "0.8"
      });

      const result = await runTask(
        workspaceRef,
        taskRef,
        apiKey
      );

      return res.status(200).json({
        agent: "AGENT X 0.8",
        ...result
      });
    }

    return res.status(400).json({
      error: "Actiune necunoscuta. Foloseste execute, list sau download."
    });

  } catch (error) {
    console.error("AGENT X TASK ENGINE:", error);

    if (
      error.code === "auth/argument-error" ||
      error.code === "auth/id-token-expired" ||
      error.code === "auth/invalid-id-token"
    ) {
      return res.status(401).json({
        error: "Sesiune expirata. Reconecteaza-te."
      });
    }

    return res.status(500).json({
      error: "Executia sarcinii a esuat.",
      details: safeString(error.message, 500)
    });
  }
}
