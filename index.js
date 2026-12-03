import cors from "cors";
import { createHmac, timingSafeEqual } from "node:crypto";
import "dotenv/config";
import express from "express";
import { MongoClient, ObjectId } from "mongodb";

const app = express();
const port = process.env.PORT || 5000;

// middleware — webhook needs the raw body for signature verification
app.use("/payments/webhook", express.raw({ type: "application/json" }));
app.use(express.json());
app.use(cors());

const client = new MongoClient(
  `mongodb+srv://${process.env.DB_USER}:${process.env.DB_PASSWORD}@cluster0.i2uahmj.mongodb.net/`,
);

console.log(client);

export async function connectToMongoDB() {
  try {
    await client.connect();
    console.log("You successfully connected to MongoDB!");
    return client;
  } catch (err) {
    console.dir(err);
  }
}

const connectedClient = await connectToMongoDB();
const database = connectedClient.db("rentoradb");
const users = database.collection("user");
const equipments = database.collection("equipment");
const bookings = database.collection("booking");
const payments = database.collection("payment");
const favorites = database.collection("favorite");

app.get("/", (req, res) => {
  res.send("Rentora server is running!");
});

app.get("/users", async (req, res) => {
  const cursor = users.find({});
  const result = await cursor.toArray();
  res.send(result);
});

// Equipment filtering lives here. The browser only sends ?key=value params.
const equipmentSearchFields = [
  "name",
  "description",
  "category",
  "location",
  "brand",
  "model",
];

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function numericPrice() {
  return {
    $convert: { input: "$price", to: "double", onError: 0, onNull: 0 },
  };
}

function buildEquipmentQuery(searchParams, forcedStatus) {
  const params = new URLSearchParams(searchParams);
  const filter = {};

  if (forcedStatus) filter.status = forcedStatus;

  const q = (params.get("q") || "").trim();
  if (q) {
    filter.$or = equipmentSearchFields.map((field) => ({
      [field]: { $regex: escapeRegex(q), $options: "i" },
    }));
  }

  for (const key of ["category", "rentalType", "status", "location"]) {
    // Public endpoint always forces approved, whatever the URL says.
    if (key === "status" && forcedStatus) continue;
    const value = (params.get(key) || "").trim();
    if (value && value !== "all") filter[key] = value;
  }

  const exprChecks = [];
  const minPrice = Number(params.get("minPrice"));
  const maxPrice = Number(params.get("maxPrice"));
  if (params.get("minPrice") && Number.isFinite(minPrice)) {
    exprChecks.push({ $gte: [numericPrice(), minPrice] });
  }
  if (params.get("maxPrice") && Number.isFinite(maxPrice)) {
    exprChecks.push({ $lte: [numericPrice(), maxPrice] });
  }
  if (exprChecks.length) filter.$expr = { $and: exprChecks };

  const sortValue = params.get("sort");
  let sort = { createdAt: -1 };
  if (sortValue === "price-low") sort = { _numericPrice: 1 };
  if (sortValue === "price-high") sort = { _numericPrice: -1 };
  if (sortValue === "name") sort = { name: 1 };

  const rawLimit = params.get("limit");
  const requestedLimit = rawLimit === null ? NaN : Number(rawLimit);
  const limit = Number.isFinite(requestedLimit)
    ? Math.min(Math.max(Math.trunc(requestedLimit), 1), 24)
    : 0;

  return { filter, sort, limit };
}

async function findEquipments(searchParams, { forcedStatus, baseFilter } = {}) {
  const { filter, sort, limit } = buildEquipmentQuery(searchParams, forcedStatus);
  const pipeline = [
    { $match: { ...(baseFilter || {}), ...filter } },
    { $addFields: { _numericPrice: numericPrice() } },
    { $sort: sort },
    { $project: { _numericPrice: 0 } },
  ];
  if (limit) pipeline.push({ $limit: limit });
  return equipments.aggregate(pipeline).toArray();
}

// Public: everyone sees all owners' approved listings.
app.get("/equipments", async (req, res) => {
  try {
    const params = new URLSearchParams(req.query);
    const wantsAvailable = params.get("availability") === "available";
    if (wantsAvailable) params.delete("availability");

    const result = await findEquipments(params, {
      forcedStatus: "approved",
    });
    const withAvailability = await attachCurrentAvailability(result);
    const filtered = wantsAvailable
      ? withAvailability.filter((item) => (item.availableQuantity ?? 0) > 0)
      : withAvailability;

    res.send(filtered);
  } catch {
    res.status(500).send({ error: "Could not load equipment." });
  }
});

app.get("/equipments/:id/availability", async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).send({ error: "Invalid equipment id." });
    }
    const equipment = await equipments.findOne({
      _id: new ObjectId(req.params.id),
    });
    if (!equipment || String(equipment.status).toLowerCase() !== "approved") {
      return res.status(404).send({ error: "Equipment not found." });
    }

    const now = new Date();
    const today = Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate()
    );
    const start = req.query.startDate ? utcDay(req.query.startDate) : today;
    const end = req.query.endDate ? utcDay(req.query.endDate) : start;
    if (start === null || end === null || end < start) {
      return res.status(400).send({ error: "Choose valid rental dates." });
    }

    const total = Number(equipment.quantity) || 0;
    const reserved = await reservedForRange(
      req.params.id,
      new Date(start),
      new Date(end)
    );
    res.send({ total, reserved, available: Math.max(0, total - reserved) });
  } catch {
    res.status(500).send({ error: "Could not check availability." });
  }
});

app.get("/equipments/:id", async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).send({ error: "Invalid equipment id." });
    }

    const result = await equipments.findOne({
      _id: new ObjectId(req.params.id),
    });
    if (!result) {
      return res.status(404).send({ error: "Equipment not found." });
    }

    const [withAvailability] = await attachCurrentAvailability([result]);
    res.send(withAvailability || result);
  } catch {
    res.status(500).send({ error: "Could not load equipment." });
  }
});

// All listings owned by one real account, including pending and rejected ones.
// The owner email comes from the session-protected Next.js route handler.
app.get("/my-equipments", async (req, res) => {
  const ownerEmail =
    typeof req.query.ownerEmail === "string" ? req.query.ownerEmail.trim() : "";
  if (!ownerEmail) {
    return res.status(400).send({ error: "ownerEmail is required." });
  }

  try {
    const owner = await findOwner(ownerEmail);
    if (!owner) {
      return res
        .status(401)
        .send({ error: "A logged-in account is required." });
    }

    const result = await findEquipments(new URLSearchParams(req.query), {
      baseFilter: { ownerEmail: owner.email },
    });
    res.send(result);
  } catch {
    res.status(500).send({ error: "Could not load equipment." });
  }
});

// Admin: every listing in the database, regardless of owner or status.
// Identity comes from the session-protected Next.js route handler, never from
// browser query params.
app.get("/admin/equipments", async (req, res) => {
  try {
    const actor = actorFromHeaders(req);
    const account = await findOwner(actor.email);
    if (!account) return res.status(401).send({ error: "Sign in required." });
    if (String(account.role || "").toLowerCase() !== "admin") {
      return res.status(403).send({ error: "Admin access required." });
    }

    const result = await findEquipments(new URLSearchParams(req.query));
    res.send(result);
  } catch {
    res.status(500).send({ error: "Could not load equipment." });
  }
});

// Lightweight total used by the admin sidebar badge.
app.get("/admin/equipments/count", async (req, res) => {
  try {
    const actor = actorFromHeaders(req);
    const account = await findOwner(actor.email);
    if (!account) return res.status(401).send({ error: "Sign in required." });
    if (String(account.role || "").toLowerCase() !== "admin") {
      return res.status(403).send({ error: "Admin access required." });
    }

    const total = await equipments.countDocuments({});
    res.send({ total });
  } catch {
    res.status(500).send({ error: "Could not count equipment." });
  }
});

// Only these fields may be changed by an owner. Owner identity and moderation
// status are always resolved on the server from the logged-in user.
const editableFields = [
  "name",
  "description",
  "category",
  "location",
  "price",
  "rentalType",
  "quantity",
  "condition",
  "brand",
  "model",
  "image",
  "terms",
];

async function findOwner(email) {
  if (!email) return null;
  return users.findOne(
    { email },
    { projection: { name: 1, email: 1, role: 1 } },
  );
}

app.post("/equipments", async (req, res) => {
  try {
    const owner = await findOwner(req.body?.ownerEmail);
    if (!owner || !["owner", "admin"].includes(owner.role)) {
      return res
        .status(401)
        .send({ error: "A logged-in owner account is required." });
    }

    const now = new Date();
    const equipment = {};
    for (const field of editableFields) {
      if (req.body[field] !== undefined) equipment[field] = req.body[field];
    }

    const result = await equipments.insertOne({
      ...equipment,
      status: "pending",
      ownerName: owner.name,
      ownerEmail: owner.email,
      createdAt: now,
      updatedAt: now,
    });
    res.send(result);
  } catch {
    res.status(500).send({ error: "Could not save equipment." });
  }
});

app.put("/equipments/:id", async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).send({ error: "Invalid equipment id." });
    }

    const owner = await findOwner(req.body?.ownerEmail);
    if (!owner) {
      return res
        .status(401)
        .send({ error: "A logged-in account is required." });
    }

    const id = new ObjectId(req.params.id);
    const existing = await equipments.findOne({ _id: id });
    if (!existing) {
      return res.status(404).send({ error: "Equipment not found." });
    }

    const isAdmin = req.body?.actorRole === "admin";
    if (existing.ownerEmail !== owner.email && !isAdmin) {
      return res
        .status(403)
        .send({ error: "You can only edit your own equipment." });
    }

    const update = { updatedAt: new Date() };
    for (const field of editableFields) {
      if (req.body[field] !== undefined) update[field] = req.body[field];
    }
    if (isAdmin && req.body.status !== undefined)
      update.status = req.body.status;

    const result = await equipments.updateOne({ _id: id }, { $set: update });
    res.send(result);
  } catch {
    res.status(500).send({ error: "Could not update equipment." });
  }
});

app.delete("/equipments/:id", async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).send({ error: "Invalid equipment id." });
    }

    const owner = await findOwner(req.body?.ownerEmail);
    if (!owner) {
      return res.status(401).send({ error: "Sign in required." });
    }

    const id = new ObjectId(req.params.id);
    const existing = await equipments.findOne({ _id: id });
    if (!existing) return res.status(404).send({ error: "Equipment not found." });

    const isAdmin = req.body?.actorRole === "admin";
    if (String(existing.ownerEmail).toLowerCase() !== owner.email && !isAdmin) {
      return res
        .status(403)
        .send({ error: "You can only delete your own equipment." });
    }

    const result = await equipments.deleteOne({ _id: id });
    // Keep the favorite collection free of dangling equipment references.
    await favorites.deleteMany({ equipmentId: String(id) });
    res.send(result);
  } catch {
    res.status(500).send({ error: "Could not delete equipment." });
  }
});

// ---------------------------------------------------------------------------
// Favorites — customer-only, stored in MongoDB. Identity always comes from the
// session headers forwarded by the Next.js route handler.
// ---------------------------------------------------------------------------

async function requireCustomer(req, res) {
  const actor = actorFromHeaders(req);
  if (!actor.email) {
    res.status(401).send({ error: "Sign in required." });
    return null;
  }
  const account = await findOwner(actor.email);
  if (!account) {
    res.status(401).send({ error: "Account not found." });
    return null;
  }
  if (String(account.role || "").toLowerCase() !== "customer") {
    res.status(403).send({ error: "Customer access required." });
    return null;
  }
  return account;
}

// Customer's saved equipment, newest first. Only approved listings are
// returned so every saved item links to a page that can be opened.
app.get("/favorites", async (req, res) => {
  try {
    const account = await requireCustomer(req, res);
    if (!account) return;

    const rows = await favorites
      .find({ customerEmail: account.email })
      .sort({ createdAt: -1 })
      .toArray();

    const ids = [...new Set(rows.map((row) => String(row.equipmentId)))]
      .filter((id) => ObjectId.isValid(id))
      .map((id) => new ObjectId(id));
    if (!ids.length) return res.send([]);

    const items = await equipments
      .find({ _id: { $in: ids }, status: "approved" })
      .toArray();
    const byId = new Map(items.map((item) => [item._id.toString(), item]));

    res.send(
      rows
        .map((row) => byId.get(String(row.equipmentId)))
        .filter(Boolean)
    );
  } catch {
    res.status(500).send({ error: "Could not load favorites." });
  }
});

// Lightweight ids for the heart buttons on the public catalog/detail pages.
app.get("/favorites/ids", async (req, res) => {
  try {
    const account = await requireCustomer(req, res);
    if (!account) return;

    const rows = await favorites
      .find(
        { customerEmail: account.email },
        { projection: { equipmentId: 1 } }
      )
      .toArray();
    res.send({ ids: rows.map((row) => String(row.equipmentId)) });
  } catch {
    res.status(500).send({ error: "Could not load favorites." });
  }
});

app.post("/favorites", async (req, res) => {
  try {
    const account = await requireCustomer(req, res);
    if (!account) return;

    const equipmentId = String(req.body?.equipmentId || "").trim();
    if (!ObjectId.isValid(equipmentId)) {
      return res.status(400).send({ error: "Invalid equipment id." });
    }

    const equipment = await equipments.findOne({
      _id: new ObjectId(equipmentId),
    });
    if (!equipment || String(equipment.status).toLowerCase() !== "approved") {
      return res.status(404).send({ error: "Equipment not found." });
    }

    await favorites.updateOne(
      { customerEmail: account.email, equipmentId },
      {
        $setOnInsert: {
          userId: account._id.toString(),
          customerEmail: account.email,
          equipmentId,
          createdAt: new Date(),
        },
      },
      { upsert: true }
    );

    res.status(201).send({ favorited: true, equipmentId });
  } catch {
    res.status(500).send({ error: "Could not save this favorite." });
  }
});

app.delete("/favorites/:equipmentId", async (req, res) => {
  try {
    const account = await requireCustomer(req, res);
    if (!account) return;

    const equipmentId = String(req.params.equipmentId || "").trim();
    if (!ObjectId.isValid(equipmentId)) {
      return res.status(400).send({ error: "Invalid equipment id." });
    }

    await favorites.deleteOne({
      customerEmail: account.email,
      equipmentId,
    });
    res.send({ favorited: false, equipmentId });
  } catch {
    res.status(500).send({ error: "Could not remove this favorite." });
  }
});

// ---------------------------------------------------------------------------
// Bookings / rentals — identity is supplied by the Next.js proxy from the
// BetterAuth session. The client never decides its own role.
// ---------------------------------------------------------------------------

function actorFromHeaders(req) {
  return {
    email: String(req.get("x-user-email") || "").trim().toLowerCase(),
    id: String(req.get("x-user-id") || "").trim(),
    role: String(req.get("x-user-role") || "customer").trim().toLowerCase(),
  };
}

function toPublicBooking(doc) {
  if (!doc) return null;
  const { _id, ...rest } = doc;
  return { ...rest, id: _id.toString() };
}

const MS_PER_DAY = 86_400_000;

function parseDate(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function utcDay(value) {
  const date = parseDate(value);
  if (!date) return null;
  return Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate()
  );
}

// A paid, not-yet-finished booking reserves its units for the whole date range.
// Cancelled/completed bookings are ignored, so their units are released.
function rangeOverlaps(booking, start, end) {
  const bookingStart = new Date(booking.startDate).getTime();
  const bookingEnd = new Date(booking.endDate).getTime();
  if (Number.isNaN(bookingStart) || Number.isNaN(bookingEnd)) return false;
  return bookingStart <= end && bookingEnd >= start;
}

async function reservedForRange(equipmentId, start, end) {
  const rows = await bookings
    .find({
      equipmentId: String(equipmentId),
      paymentStatus: "paid",
      bookingStatus: { $in: ["pending", "confirmed"] },
    })
    .toArray();
  return rows
    .filter((booking) => rangeOverlaps(booking, start, end))
    .reduce((sum, booking) => sum + (Number(booking.quantity) || 0), 0);
}

function todayUtcRange() {
  const now = new Date();
  const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return { start: new Date(start), end: new Date(start) };
}

async function attachCurrentAvailability(items) {
  if (!Array.isArray(items) || items.length === 0) return items;

  const ids = items.map((item) => String(item._id ?? item.id ?? ""));
  const { start, end } = todayUtcRange();
  const rows = await bookings
    .find({
      equipmentId: { $in: ids },
      paymentStatus: "paid",
      bookingStatus: { $in: ["pending", "confirmed"] },
    })
    .project({ equipmentId: 1, quantity: 1, startDate: 1, endDate: 1 })
    .toArray();

  const reservedById = new Map();
  for (const booking of rows) {
    if (!rangeOverlaps(booking, start, end)) continue;
    const key = String(booking.equipmentId);
    reservedById.set(
      key,
      (reservedById.get(key) || 0) + (Number(booking.quantity) || 0),
    );
  }

  return items.map((item) => {
    const id = String(item._id ?? item.id ?? "");
    const total = Math.max(0, Number(item.quantity) || 0);
    const reserved = reservedById.get(id) || 0;
    const availableQuantity = Math.max(0, total - reserved);
    return { ...item, reservedQuantity: reserved, availableQuantity };
  });
}

// Shared validation for the rental checkout session. Prices always come from
// the equipment record on the server, never from the browser.
async function resolveBookingDraft(actor, body) {
  const account = await findOwner(actor.email);
  if (!account) return { status: 401, error: "Account not found." };
  const role = String(account.role || "").toLowerCase();
  if (role !== "customer") {
    return { status: 403, error: "Only customer accounts can create bookings." };
  }

  const { equipmentId, startDate, endDate } = body || {};
  if (!ObjectId.isValid(equipmentId)) {
    return { status: 400, error: "Invalid equipment id." };
  }

  const equipment = await equipments.findOne({
    _id: new ObjectId(equipmentId),
  });
  if (!equipment || String(equipment.status).toLowerCase() !== "approved") {
    return {
      status: 404,
      error: "This equipment is not available for booking.",
    };
  }

  const now = new Date();
  const today = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate()
  );
  const startDay = startDate ? utcDay(startDate) : today;
  const parsedEnd = endDate ? utcDay(endDate) : null;
  if (startDay === null || (endDate && parsedEnd === null)) {
    return { status: 400, error: "Choose valid rental dates." };
  }
  if (startDay < today) {
    return { status: 400, error: "Start date cannot be in the past." };
  }

  const legacyDays = Number(body?.days);
  const endDay =
    parsedEnd ??
    startDay +
      (Number.isInteger(legacyDays) ? Math.max(0, legacyDays - 1) : 0) *
        MS_PER_DAY;
  if (endDay < startDay) {
    return { status: 400, error: "End date cannot be before the start date." };
  }
  const days = Math.round((endDay - startDay) / MS_PER_DAY) + 1;
  const quantity = Number(body?.quantity ?? 1);
  if (!Number.isInteger(days) || days < 1 || days > 365) {
    return { status: 400, error: "Choose a valid rental duration." };
  }

  const total = Number(equipment.quantity) || 0;
  const reserved = await reservedForRange(
    equipmentId,
    new Date(startDay),
    new Date(endDay),
  );
  const available = Math.max(0, total - reserved);
  if (available < 1) {
    return { status: 409, error: "No units are available for these dates." };
  }
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > available) {
    return { status: 400, error: `Only ${available} unit(s) are available.` };
  }

  const contactNumber = String(body?.contactNumber || "").trim();
  const deliveryAddress = String(body?.deliveryAddress || "").trim();
  if (!contactNumber || !deliveryAddress) {
    return { status: 400, error: "Add a contact number and delivery address." };
  }

  const price = Number(equipment.price) || 0;
  const subtotal = price * days * quantity;
  const serviceFee = Math.round(subtotal * 0.05);

  return {
    account,
    equipment,
    start: new Date(startDay),
    end: new Date(endDay),
    days,
    quantity,
    contactNumber,
    deliveryAddress,
    notes: String(body?.notes || "").trim(),
    price,
    subtotal,
    serviceFee,
    totalAmount: subtotal + serviceFee,
  };
}

function metaText(value, max = 480) {
  return String(value ?? "").slice(0, max);
}

async function stripeGetSession(secret, sessionId) {
  const response = await fetch(
    `https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}?expand[]=line_items`,
    { headers: { Authorization: `Bearer ${secret}` } },
  );
  if (!response.ok) return null;
  return response.json();
}

// Writes the booking + payment only for a paid Checkout Session. Called from
// the success page and the webhook, and is safe to run more than once.
async function fulfillBookingSession(session) {
  if (session?.metadata?.kind !== "booking") {
    return { status: 400, error: "Not a rental checkout session." };
  }

  const existing = await bookings.findOne({ stripeSessionId: session.id });
  if (existing) return { booking: existing };

  const meta = session.metadata || {};
  if (!ObjectId.isValid(meta.equipmentId)) {
    return { status: 400, error: "Invalid booking metadata." };
  }

  const equipment = await equipments.findOne({
    _id: new ObjectId(meta.equipmentId),
  });
  if (!equipment) {
    return { status: 404, error: "This equipment no longer exists." };
  }

  const start = new Date(meta.startDate);
  const end = new Date(meta.endDate);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
    return { status: 400, error: "Invalid booking dates." };
  }

  const quantity = Number(meta.quantity) || 0;
  const total = Number(equipment.quantity) || 0;
  const reserved = await reservedForRange(meta.equipmentId, start, end);
  const available = Math.max(0, total - reserved);
  if (quantity < 1 || quantity > available) {
    return {
      status: 409,
      error: `Only ${available} unit(s) are available for these dates.`,
    };
  }

  const days =
    Number(meta.days) || Math.round((end - start) / MS_PER_DAY) + 1;
  const now = new Date();
  const totalAmount = Number(session.amount_total) / 100;

  const booking = {
    equipmentId: String(meta.equipmentId),
    equipmentName: equipment.name,
    equipmentImage: equipment.image || "",
    category: equipment.category || "",
    location: equipment.location || "",
    ownerId: String(equipment.ownerId || ""),
    ownerName: equipment.ownerName || "",
    ownerEmail: equipment.ownerEmail || "",
    customerId: meta.customerId || session.client_reference_id || "",
    customerName: meta.customerName || meta.customerEmail,
    customerEmail: meta.customerEmail,
    startDate: start,
    endDate: end,
    days,
    quantity,
    contactNumber: meta.contactNumber || "",
    deliveryAddress: meta.deliveryAddress || "",
    notes: meta.notes || "",
    price: Number(meta.price) || 0,
    subtotal: Number(meta.subtotal) || 0,
    serviceFee: Number(meta.serviceFee) || 0,
    totalAmount,
    paymentStatus: "paid",
    // Payment is done; the owner still confirms the rental.
    bookingStatus: "pending",
    stripeSessionId: session.id,
    stripePaymentIntentId:
      typeof session.payment_intent === "string"
        ? session.payment_intent
        : session.payment_intent?.id || "",
    paidAt: now,
    createdAt: now,
    updatedAt: now,
  };

  const result = await bookings.insertOne(booking);
  await payments.insertOne({
    sessionId: session.id,
    stripeSessionId: session.id,
    transactionId: booking.stripePaymentIntentId,
    paymentIntentId: booking.stripePaymentIntentId,
    bookingId: result.insertedId.toString(),
    customerId: booking.customerId,
    customerEmail: booking.customerEmail,
    ownerId: booking.ownerId,
    ownerEmail: booking.ownerEmail,
    equipmentId: booking.equipmentId,
    amount: booking.totalAmount,
    currency: session.currency || "bdt",
    plan: "booking",
    status: "paid",
    createdAt: now,
  });

  return { booking: await bookings.findOne({ _id: result.insertedId }) };
}

async function handleBookingConfirm(req, res) {
  try {
    const actor = actorFromHeaders(req);
    if (!actor.email) {
      return res.status(401).send({ error: "Sign in required." });
    }
    const account = await findOwner(actor.email);
    if (!account) return res.status(401).send({ error: "Account not found." });
    const role = String(account.role || "").toLowerCase();
    if (role !== "customer") {
      return res
        .status(403)
        .send({ error: "Only customer accounts can create bookings." });
    }

    const secret = process.env.STRIPE_SECRET_KEY;
    if (!secret) {
      return res.status(503).send({ error: "Stripe is not configured yet." });
    }

    const sessionId = String(
      req.body?.sessionId || req.body?.stripeSessionId || "",
    ).trim();
    if (!/^cs_[A-Za-z0-9_]+$/.test(sessionId)) {
      return res
        .status(400)
        .send({ error: "A paid Stripe checkout session is required." });
    }

    const session = await stripeGetSession(secret, sessionId);
    if (!session) {
      return res.status(404).send({ error: "Checkout session not found." });
    }
    if (session.payment_status !== "paid") {
      return res.status(409).send({ error: "Payment is not complete yet." });
    }
    if (
      String(session.metadata?.customerEmail || "").toLowerCase() !==
      account.email.toLowerCase()
    ) {
      return res
        .status(403)
        .send({ error: "This payment does not belong to your account." });
    }

    const result = await fulfillBookingSession(session);
    if (result.error) {
      return res.status(result.status || 400).send({ error: result.error });
    }

    res.status(201).send(toPublicBooking(result.booking));
  } catch {
    res.status(500).send({ error: "Could not save the booking." });
  }
}

// Bookings can no longer be created directly — only a paid session can.
app.post("/bookings", handleBookingConfirm);
app.post("/bookings/confirm", handleBookingConfirm);

// Creates a Stripe Checkout session for the rental amount (price_data), so no
// booking record exists until the payment is completed.
app.post("/bookings/checkout", async (req, res) => {
  try {
    const actor = actorFromHeaders(req);
    if (!actor.email) {
      return res.status(401).send({ error: "Sign in required." });
    }

    const draft = await resolveBookingDraft(actor, req.body);
    if (draft.error) {
      return res.status(draft.status || 400).send({ error: draft.error });
    }

    const secret = process.env.STRIPE_SECRET_KEY;
    if (!secret) {
      return res.status(503).send({ error: "Stripe is not configured yet." });
    }

    const origin = process.env.CLIENT_URL || "http://localhost:3000";
    const equipmentId = String(draft.equipment._id);
    const body = new URLSearchParams({
      mode: "payment",
      "line_items[0][quantity]": "1",
      "line_items[0][price_data][currency]": "bdt",
      "line_items[0][price_data][unit_amount]": String(
        Math.round(draft.totalAmount * 100),
      ),
      "line_items[0][price_data][product_data][name]": metaText(
        `Rent ${draft.equipment.name}`,
      ),
      "line_items[0][price_data][product_data][description]": metaText(
        `${draft.days} day(s) × ${draft.quantity} unit(s)`,
      ),
      customer_email: draft.account.email,
      success_url: `${origin}/checkout/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}/equipment/${equipmentId}/rent`,
      integration_identifier: "rentora_web_001",
      "metadata[kind]": "booking",
      "metadata[equipmentId]": equipmentId,
      "metadata[ownerEmail]": metaText(draft.equipment.ownerEmail || ""),
      "metadata[customerId]": metaText(actor.id || ""),
      "metadata[customerName]": metaText(draft.account.name || ""),
      "metadata[customerEmail]": metaText(draft.account.email || ""),
      "metadata[startDate]": draft.start.toISOString(),
      "metadata[endDate]": draft.end.toISOString(),
      "metadata[days]": String(draft.days),
      "metadata[quantity]": String(draft.quantity),
      "metadata[contactNumber]": metaText(draft.contactNumber),
      "metadata[deliveryAddress]": metaText(draft.deliveryAddress),
      "metadata[notes]": metaText(draft.notes),
      "metadata[price]": String(draft.price),
      "metadata[subtotal]": String(draft.subtotal),
      "metadata[serviceFee]": String(draft.serviceFee),
      "metadata[totalAmount]": String(draft.totalAmount),
    });

    const response = await fetch("https://api.stripe.com/v1/checkout/sessions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${secret}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body,
    });
    const session = await response.json();
    if (!response.ok) {
      return res
        .status(502)
        .send({ error: session.error?.message || "Stripe checkout failed." });
    }

    res.send({ url: session.url, sessionId: session.id });
  } catch {
    res.status(500).send({ error: "Could not start checkout." });
  }
});

app.get("/bookings", async (req, res) => {
  try {
    const actor = actorFromHeaders(req);
    const account = await findOwner(actor.email);
    if (!account) return res.status(401).send({ error: "Sign in required." });
    const role = String(account.role || "").toLowerCase();
    const email = account.email;

    const scope = String(req.query.scope || "");
    let filter = {};
    if (scope === "owner" || (role === "owner" && !scope)) {
      if (role !== "owner" && role !== "admin") {
        return res.status(403).send({ error: "Owner access required." });
      }
      filter = { ownerEmail: email };
    } else if (role === "customer") {
      filter = { customerEmail: email };
    } else if (role !== "admin") {
      return res.status(403).send({ error: "Not allowed to view bookings." });
    }

    const rows = await bookings.find(filter).sort({ createdAt: -1 }).toArray();
    res.send(rows.map(toPublicBooking));
  } catch {
    res.status(500).send({ error: "Could not load bookings." });
  }
});

app.patch("/bookings/:id/status", async (req, res) => {
  try {
    const actor = actorFromHeaders(req);
    const account = await findOwner(actor.email);
    if (!account) return res.status(401).send({ error: "Sign in required." });
    const role = String(account.role || "").toLowerCase();
    if (!["owner", "admin"].includes(role)) {
      return res.status(403).send({ error: "Owner or admin access required." });
    }

    const status = String(req.body?.status || "").toLowerCase();
    if (!["confirmed", "cancelled", "completed"].includes(status)) {
      return res.status(400).send({ error: "Invalid booking status." });
    }
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).send({ error: "Invalid booking id." });
    }

    const booking = await bookings.findOne({ _id: new ObjectId(req.params.id) });
    if (!booking) return res.status(404).send({ error: "Booking not found." });
    if (
      role === "owner" &&
      String(booking.ownerEmail).toLowerCase() !== (account?.email || actor.email)
    ) {
      return res
        .status(403)
        .send({ error: "You can only manage rentals for your own equipment." });
    }

    await bookings.updateOne(
      { _id: booking._id },
      { $set: { bookingStatus: status, updatedAt: new Date() } },
    );
    res.send({ id: booking._id.toString(), bookingStatus: status });
  } catch {
    res.status(500).send({ error: "Could not update the booking." });
  }
});

// Stripe Checkout via REST — no extra server dependency needed.
app.post("/payments/checkout", async (req, res) => {
  try {
    const actor = actorFromHeaders(req);
    if (!actor.email) {
      return res.status(401).send({ error: "Sign in required." });
    }
    const account = await findOwner(actor.email);
    if (!account) return res.status(401).send({ error: "Account not found." });

    const secret = process.env.STRIPE_SECRET_KEY;
    if (!secret) {
      return res.status(503).send({
        error:
          "Stripe is not configured yet. The booking is saved and awaiting payment.",
      });
    }

    const booking = await bookings.findOne({
      _id: new ObjectId(String(req.body?.bookingId)),
    });
    if (!booking) return res.status(404).send({ error: "Booking not found." });
    if (String(booking.customerEmail).toLowerCase() !== actor.email) {
      return res.status(403).send({ error: "This booking is not yours." });
    }

    const origin = process.env.CLIENT_URL || "http://localhost:3000";
    const body = new URLSearchParams({
      mode: "payment",
      "line_items[0][quantity]": "1",
      "line_items[0][price_data][currency]": "bdt",
      "line_items[0][price_data][unit_amount]": String(
        Number(booking.totalAmount) * 100,
      ),
      "line_items[0][price_data][product_data][name]": booking.equipmentName,
      success_url: `${origin}/dashboard/rentals?payment=success&booking=${booking._id}`,
      cancel_url: `${origin}/dashboard/rentals?payment=cancelled&booking=${booking._id}`,
      "metadata[bookingId]": booking._id.toString(),
      "customer_email": booking.customerEmail,
    });

    const response = await fetch("https://api.stripe.com/v1/checkout/sessions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${secret}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body,
    });
    const session = await response.json();
    if (!response.ok) {
      return res
        .status(502)
        .send({ error: session.error?.message || "Stripe checkout failed." });
    }
    res.send({ url: session.url, sessionId: session.id });
  } catch {
    res.status(500).send({ error: "Could not start checkout." });
  }
});

function paymentIntentIdOf(session) {
  const intent = session?.payment_intent;
  return typeof intent === "string" ? intent : intent?.id || "";
}

// Verifies a paid Checkout Session for the signed-in user, stores the payment,
// creates the booking (if any) and upgrades the account for the Pro plan.
app.post("/payments/checkout-verify", async (req, res) => {
  try {
    const actor = actorFromHeaders(req);
    if (!actor.email) {
      return res.status(401).send({ error: "Sign in required." });
    }

    const secret = process.env.STRIPE_SECRET_KEY;
    if (!secret) {
      return res.status(503).send({ error: "Stripe is not configured yet." });
    }

    const user = await users.findOne({ email: actor.email });
    if (!user) return res.status(401).send({ error: "Account not found." });

    const sessionId = String(req.body?.sessionId || "").trim();
    if (!/^cs_[A-Za-z0-9_]+$/.test(sessionId)) {
      return res.status(400).send({ error: "Invalid checkout session id." });
    }

    const session = await stripeGetSession(secret, sessionId);
    if (!session) {
      return res.status(404).send({ error: "Checkout session not found." });
    }
    if (session.payment_status !== "paid") {
      return res.status(409).send({ error: "Payment is not complete yet." });
    }

    const sessionEmail = String(
      session.customer_details?.email ||
        session.customer_email ||
        session.metadata?.customerEmail ||
        "",
    ).toLowerCase();
    if (!sessionEmail || sessionEmail !== String(user.email).toLowerCase()) {
      return res
        .status(403)
        .send({ error: "This checkout session is not for your account." });
    }

    const transactionId = paymentIntentIdOf(session);
    // Sessions created before the plan metadata existed are still recognised by
    // their Stripe price, so a past Pro payment can be verified retroactively.
    const proPriceId =
      process.env.STRIPE_PRO_PRICE_ID || "price_1UhYZS3vaGZaNfIXfnoiWxYl";
    const isProPlan =
      session.metadata?.plan === "pro" ||
      session.metadata?.kind === "pro" ||
      (session.metadata?.kind !== "booking" &&
        (session.line_items?.data || []).some(
          (item) => item?.price?.id === proPriceId,
        ));

    let booking = null;
    if (session.metadata?.kind === "booking") {
      const result = await fulfillBookingSession(session);
      if (result.error) {
        return res.status(result.status || 400).send({ error: result.error });
      }
      booking = result.booking;
    }

    const now = new Date();
    const payment = {
      sessionId: session.id,
      stripeSessionId: session.id,
      transactionId,
      paymentIntentId: transactionId,
      bookingId: booking ? booking._id.toString() : "",
      customerId: String(user._id),
      customerName: user.name || "",
      customerEmail: user.email,
      ownerId: booking?.ownerId || "",
      ownerEmail: booking?.ownerEmail || "",
      equipmentId: booking?.equipmentId || session.metadata?.equipmentId || "",
      amount: Number(session.amount_total) / 100,
      currency: session.currency || "bdt",
      plan: isProPlan
        ? "pro"
        : session.metadata?.plan || session.metadata?.kind || "payment",
      status: "paid",
      createdAt: now,
    };

    const existingPayment = await payments.findOne({
      stripeSessionId: session.id,
    });
    if (existingPayment) {
      await payments.updateOne(
        { _id: existingPayment._id },
        { $set: { ...payment, createdAt: existingPayment.createdAt || now } },
      );
    } else {
      await payments.insertOne(payment);
    }

    let premium = Boolean(user.isPremium);
    if (isProPlan) {
      await users.updateOne(
        { _id: user._id },
        {
          $set: {
            isPremium: true,
            premiumPlan: "RentoraPro",
            premiumSince: user.premiumSince || now,
            updatedAt: now,
          },
        },
      );
      premium = true;
    }

    res.send({
      sessionId: session.id,
      transactionId,
      paymentStatus: session.payment_status,
      amount: Number(session.amount_total) / 100,
      currency: session.currency || "bdt",
      customerEmail: user.email,
      customerName: user.name || "",
      plan: payment.plan,
      premium,
      paidAt: now.toISOString(),
      booking: booking ? toPublicBooking(booking) : null,
    });
  } catch {
    res.status(500).send({ error: "Could not verify this payment." });
  }
});

app.post("/payments/webhook", async (req, res) => {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) return res.status(503).send({ error: "Webhook not configured." });

  const signature = req.get("stripe-signature") || "";
  const part = signature.split(",").map((item) => item.split("="));
  const timestamp = part.find(([key]) => key === "t")?.[1];
  const received = part.find(([key]) => key === "v1")?.[1];
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from("");
  const expected = createHmac("sha256", secret)
    .update(`${timestamp}.${raw.toString()}`)
    .digest("hex");

  if (
    !timestamp ||
    !received ||
    received.length !== expected.length ||
    !timingSafeEqual(Buffer.from(received), Buffer.from(expected))
  ) {
    return res.status(400).send({ error: "Invalid Stripe signature." });
  }

  try {
    const event = JSON.parse(raw.toString());
    if (event.type === "checkout.session.completed") {
      const object = event.data?.object || {};
      if (object.metadata?.kind === "booking") {
        const result = await fulfillBookingSession(object);
        if (result.error) {
          return res.status(400).send({ error: result.error });
        }
      } else {
        const bookingId = object.metadata?.bookingId;
        if (ObjectId.isValid(bookingId)) {
          const booking = await bookings.findOne({
            _id: new ObjectId(bookingId),
          });
          if (booking && booking.paymentStatus !== "paid") {
            const now = new Date();
            await bookings.updateOne(
              { _id: booking._id },
              {
                $set: {
                  paymentStatus: "paid",
                  bookingStatus: "confirmed",
                  updatedAt: now,
                },
              },
            );
            await payments.insertOne({
              bookingId: booking._id.toString(),
              customerId: booking.customerId,
              customerEmail: booking.customerEmail,
              ownerId: booking.ownerId,
              ownerEmail: booking.ownerEmail,
              equipmentId: booking.equipmentId,
              amount: booking.totalAmount,
              currency: "bdt",
              stripeSessionId: object.id,
              status: "paid",
              createdAt: now,
            });
          }
        }
      }
    }
    res.send({ received: true });
  } catch {
    res.status(500).send({ error: "Could not process webhook." });
  }
});

app.listen(port, () => {
  console.log(`Example app listening on port ${port}`);
});
