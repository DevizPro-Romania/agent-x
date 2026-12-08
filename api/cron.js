
import admin from "firebase-admin";

function getFirebaseAdmin() {
  if (admin.apps.length) return admin.app();

  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) throw new Error("Lipsește FIREBASE_SERVICE_ACCOUNT.");

  const serviceAccount = JSON.parse(raw);

  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
  });

  return admin.app();
}

export default async function handler(req, res) {
  if (req.method !== "GET") {
    return res.status(405).json({ error: "Metodă neacceptată." });
  }

  const secret = process.env.CRON_SECRET;

  if (!secret || req.headers.authorization !== `Bearer ${secret}`) {
    return res.status(401).json({ error: "Acces neautorizat." });
  }

  try {
    const uid = process.env.AGENT_X_OWNER_UID;
    if (!uid) throw new Error("Lipsește AGENT_X_OWNER_UID.");

    const app = getFirebaseAdmin();
    const db = app.firestore();

    const ref = db.collection("agent_x_users")
      .doc(uid)
      .collection("private")
      .doc("workspace");

    const snapshot = await ref.get();

    if (!snapshot.exists) {
      return res.status(404).json({
        error: "Memoria Agent X nu a fost găsită."
      });
    }

    const workspace = snapshot.data() || {};
    const tasks = Array.isArray(workspace.tasks) ? workspace.tasks : [];
    const pendingTasks = tasks.filter(task => task && task.done !== true);

    const report = {
      agent: "AGENT X 0.8",
      status: "active",
      message: "Memoria a fost citită și sarcinile au fost verificate.",
      timestamp: new Date().toISOString(),
      tasksChecked: tasks.length,
      pendingTasks: pendingTasks.length,
      actionsExecuted: 0
    };

    await ref.set({
      lastAgentCheck: report
    }, { merge: true });

    console.log("AGENT X CRON:", report);

    return res.status(200).json(report);

  } catch (error) {
    console.error("AGENT X CRON ERROR:", error);

    return res.status(500).json({
      error: "Eroare în motorul autonom."
    });
  }
}
