import * as admin from "firebase-admin";
import { defineSecret, defineString } from "firebase-functions/params";
import { onDocumentWritten } from "firebase-functions/v2/firestore";
import { onRequest } from "firebase-functions/v2/https";
import { MercadoPagoConfig, Payment, Preference } from "mercadopago";

admin.initializeApp();

const db = admin.firestore();
const REGION = "us-central1";

const mercadoPagoAccessToken = defineSecret("MERCADOPAGO_ACCESS_TOKEN");
const appBaseUrl = defineString("APP_BASE_URL");

function getMercadoPagoClient(): MercadoPagoConfig {
  const accessToken = mercadoPagoAccessToken.value();

  if (!accessToken) {
    throw new Error("Missing Mercado Pago access token secret");
  }

  return new MercadoPagoConfig({ accessToken });
}

function getWebhookUrl(): string {
  const projectId = process.env.GCLOUD_PROJECT ?? process.env.GCP_PROJECT;

  if (!projectId) {
    throw new Error("Missing Firebase project ID in runtime environment");
  }

  return `https://${REGION}-${projectId}.cloudfunctions.net/mercadoPagoWebhook`;
}

export const createPreference = onRequest(
  { cors: true, region: REGION, secrets: [mercadoPagoAccessToken] },
  async (req, res) => {
    try {
      if (req.method !== "POST") {
        res.status(405).json({ error: "Method not allowed" });
        return;
      }

      const { rideId, title, unitPrice, quantity, payerEmail, userId } = req.body;

      if (!rideId || !title || !unitPrice || !quantity || !payerEmail || !userId) {
        res.status(400).json({ error: "Missing required fields" });
        return;
      }

      const preference = new Preference(getMercadoPagoClient());

      const result = await preference.create({
        body: {
          items: [
            {
              id: rideId,
              title,
              quantity: Number(quantity),
              unit_price: Number(unitPrice),
              currency_id: "COP",
            },
          ],
          payer: {
            email: payerEmail,
          },
          external_reference: rideId,
          back_urls: {
            success: `${appBaseUrl.value()}/payment/success`,
            failure: `${appBaseUrl.value()}/payment/failure`,
            pending: `${appBaseUrl.value()}/payment/pending`,
          },
          auto_return: "approved",
          notification_url: getWebhookUrl(),
        },
      });

      await db.collection("payments").doc(rideId).set(
        {
          rideId,
          userId,
          payerEmail,
          status: "pending",
          preferenceId: result.id ?? null,
          initPoint: result.init_point ?? null,
          sandboxInitPoint: result.sandbox_init_point ?? null,
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

      res.status(200).json({
        preferenceId: result.id,
        initPoint: result.init_point,
        sandboxInitPoint: result.sandbox_init_point,
      });
    } catch (error: any) {
      console.error("createPreference error:", error);
      res.status(500).json({
        error: "Failed to create preference",
        details: error.message ?? "Unknown error",
      });
    }
  }
);

export const mercadoPagoWebhook = onRequest(
  { cors: true, region: REGION, secrets: [mercadoPagoAccessToken] },
  async (req, res) => {
    try {
      if (req.method !== "POST") {
        res.status(405).send("Method not allowed");
        return;
      }

      const body = req.body;
      console.log("Webhook payload:", JSON.stringify(body));

      const topic = body.type || body.topic;
      const paymentId = body?.data?.id;

      if (topic !== "payment" || !paymentId) {
        res.status(200).send("Ignored");
        return;
      }

      const paymentApi = new Payment(getMercadoPagoClient());
      const payment = await paymentApi.get({ id: String(paymentId) });

      const externalReference = payment.external_reference;
      const status = payment.status;

      if (!externalReference) {
        res.status(200).send("No external_reference");
        return;
      }

      await db.collection("payments").doc(externalReference).set(
        {
          paymentId: String(paymentId),
          mpStatus: status,
          status:
            status === "approved"
              ? "approved"
              : status === "pending"
                ? "pending"
                : "rejected",
          paymentMethodId: payment.payment_method_id ?? null,
          statusDetail: payment.status_detail ?? null,
          transactionAmount: payment.transaction_amount ?? null,
          paidAt: payment.date_approved ?? null,
          raw: payment,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

      await db.collection("rides").doc(externalReference).set(
        {
          paymentStatus:
            status === "approved"
              ? "approved"
              : status === "pending"
                ? "pending"
                : "rejected",
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

      res.status(200).send("OK");
    } catch (error: any) {
      console.error("mercadoPagoWebhook error:", error);
      res.status(500).send("Webhook error");
    }
  }
);

export const getPaymentStatus = onRequest(
  { cors: true, region: REGION },
  async (req, res) => {
    try {
      const rideId = req.query.rideId as string;

      if (!rideId) {
        res.status(400).json({ error: "rideId is required" });
        return;
      }

      const doc = await db.collection("payments").doc(rideId).get();

      if (!doc.exists) {
        res.status(404).json({ error: "Payment not found" });
        return;
      }

      res.status(200).json(doc.data());
    } catch (error: any) {
      console.error("getPaymentStatus error:", error);
      res.status(500).json({ error: "Failed to get payment status" });
    }
  }
);

export const syncUserLoginHoursAnalytics = onDocumentWritten(
  {
    document: "users/{uid}/engagement/summary",
    region: REGION,
  },
  async (event) => {
    const uid = event.params.uid;
    const afterSnapshot = event.data?.after;

    if (!afterSnapshot?.exists) {
      const deletions: Array<Promise<unknown>> = [];

      for (let hour = 0; hour < 24; hour++) {
        deletions.push(
          db
            .collection("analytics_user_login_hours")
            .doc(`${uid}_${hour}`)
            .delete()
            .catch(() => null)
        );
      }

      await Promise.all(deletions);
      return;
    }

    const summary = afterSnapshot.data() ?? {};
    const userSnap = await db.collection("users").doc(uid).get();
    const userData = userSnap.data() ?? {};

    const hourCounts =
      (summary.hourCounts as Record<string, unknown> | undefined) ?? {};
    const preferredHour =
      typeof summary.preferredHour === "number" ? summary.preferredHour : null;
    const rollingWindowDays =
      typeof summary.rollingWindowDays === "number" ?
        summary.rollingWindowDays :
        30;

    const writes: Array<Promise<FirebaseFirestore.WriteResult>> = [];

    for (let hour = 0; hour < 24; hour++) {
      const rawConnections = hourCounts[String(hour)];
      const connections =
        typeof rawConnections === "number" ? rawConnections : 0;

      writes.push(
        db
          .collection("analytics_user_login_hours")
          .doc(`${uid}_${hour}`)
          .set(
            {
              userId: uid,
              fullName:
                typeof userData.fullName === "string" &&
                  userData.fullName.trim().length > 0 ?
                  userData.fullName :
                  `User ${uid.substring(0, 6)}`,
              email: typeof userData.email === "string" ? userData.email : "",
              role:
                typeof userData.role === "string" ?
                  userData.role :
                  "passenger",
              hour,
              connections,
              preferredHour,
              rollingWindowDays,
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            },
            { merge: true }
          )
      );
    }

    await Promise.all(writes);
  }
);
