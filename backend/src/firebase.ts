import admin from "firebase-admin";
import { getFirestore } from "firebase-admin/firestore";
import type { Request, Response, NextFunction } from "express";

const projectId =
  process.env.SAKIB_FIREBASE_PROJECT_ID?.trim() ||
  process.env.FIREBASE_PROJECT_ID?.trim() ||
  "sgtopup-37092";
const databaseId =
  process.env.FIRESTORE_DATABASE_ID || "ai-studio-android-sakibai-d3565548-81fc-46a3-b86d-2f25d3525377";

function parseServiceAccountFromEnv(): admin.ServiceAccount | null {
  const raw = (
    process.env.SAKIB_FIREBASE_SERVICE_ACCOUNT_JSON ||
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON
  )?.trim();
  if (!raw) return null;
  try {
    const jsonText = raw.startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8");
    const parsed = JSON.parse(jsonText) as admin.ServiceAccount;
    return parsed;
  } catch {
    console.warn("[sakib-firebase] FIREBASE_SERVICE_ACCOUNT_JSON is set but could not be parsed as JSON/base64 JSON.");
    return null;
  }
}

if (!admin.apps.length) {
  const serviceAccount = parseServiceAccountFromEnv();
  const options: admin.AppOptions = {
    projectId,
    storageBucket: process.env.FIREBASE_STORAGE_BUCKET?.trim() || undefined,
  };
  if (serviceAccount) {
    options.credential = admin.credential.cert(serviceAccount);
  }
  admin.initializeApp(options);
}

export const db = getFirestore(admin.app(), databaseId);
export const auth = admin.auth();
export const storage = () => admin.storage();
export const serverTimestamp = () => admin.firestore.FieldValue.serverTimestamp();

export interface AuthedRequest extends Request {
  uid?: string;
  userEmail?: string;
}

export async function requireFirebaseAuth(
  req: AuthedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const header = req.headers.authorization || "";
    if (!header.startsWith("Bearer ")) {
      res.status(401).json({ error: "Missing Bearer Firebase ID token." });
      return;
    }
    const idToken = header.slice("Bearer ".length).trim();
    if (!idToken) {
      res.status(401).json({ error: "Empty Firebase ID token." });
      return;
    }
    const decoded = await auth.verifyIdToken(idToken);
    req.uid = decoded.uid;
    req.userEmail = decoded.email;
    next();
  } catch {
    res.status(401).json({ error: "Invalid or expired Firebase Authentication token." });
  }
}

export async function writeAuditLog(
  uid: string,
  category: string,
  action: string,
  detail: string,
  level: "INFO" | "WARN" | "ERROR" = "INFO"
): Promise<void> {
  await db
    .collection("users")
    .doc(uid)
    .collection("logs")
    .add({
      userId: uid,
      category: category.slice(0, 80),
      action: action.slice(0, 240),
      detail: detail.slice(0, 3900),
      level,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
}
