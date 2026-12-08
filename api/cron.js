
export default async function handler(req, res) {
  if (req.method !== "GET") {
    return res.status(405).json({
      error: "Metodă neacceptată"
    });
  }

  const secret = process.env.CRON_SECRET;

  if (!secret) {
    return res.status(500).json({
      error: "CRON_SECRET nu este configurat."
    });
  }

  const authorization = req.headers.authorization;

  if (authorization !== `Bearer ${secret}`) {
    return res.status(401).json({
      error: "Acces neautorizat."
    });
  }

  try {
    const report = {
      agent: "AGENT X 0.8",
      status: "active",
      message: "Verificarea automată a fost executată.",
      timestamp: new Date().toISOString(),
      tasksChecked: 0,
      actionsExecuted: 0
    };

    console.log("AGENT X CRON:", report);

    return res.status(200).json(report);

  } catch (error) {
    console.error("AGENT X CRON ERROR:", error);

    return res.status(500).json({
      error: "Eroare în motorul autonom."
    });
  }
}
