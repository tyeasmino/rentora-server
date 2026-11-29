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

  const priceChecks = [];
  const minPrice = Number(params.get("minPrice"));
  const maxPrice = Number(params.get("maxPrice"));
  if (params.get("minPrice") && Number.isFinite(minPrice)) {
    priceChecks.push({ $gte: [numericPrice(), minPrice] });
  }
  if (params.get("maxPrice") && Number.isFinite(maxPrice)) {
    priceChecks.push({ $lte: [numericPrice(), maxPrice] });
  }
  if (priceChecks.length) filter.$expr = { $and: priceChecks };

  const sortValue = params.get("sort");
  let sort = { createdAt: -1 };
  if (sortValue === "price-low") sort = { _numericPrice: 1 };
  if (sortValue === "price-high") sort = { _numericPrice: -1 };
  if (sortValue === "name") sort = { name: 1 };

  return { filter, sort };
}

async function findEquipments(searchParams, { forcedStatus, baseFilter } = {}) {
  const { filter, sort } = buildEquipmentQuery(searchParams, forcedStatus);
  return equipments
    .aggregate([
      { $match: { ...(baseFilter || {}), ...filter } },
      { $addFields: { _numericPrice: numericPrice() } },
      { $sort: sort },
      { $project: { _numericPrice: 0 } },
    ])
    .toArray();
}

// Public: everyone sees all owners' approved listings.
app.get("/equipments", async (req, res) => {
  try {
    const result = await findEquipments(new URLSearchParams(req.query), {
      forcedStatus: "approved",
    });
    res.send(result);
  } catch {
    res.status(500).send({ error: "Could not load equipment." });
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

    res.send(result);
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
  const id = req.params.id;
  const query = { _id: new ObjectId(id) };
  const result = await equipments.deleteOne(query);
  res.send(result);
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

app.post("/bookings", async (req, res) => {
  try {
    const actor = actorFromHeaders(req);
    if (!actor.email) {
      return res.status(401).send({ error: "Sign in required." });
    }
    const account = await findOwner(actor.email);
    if (!account) return res.status(401).send({ error: "Account not found." });
    const role = account.role || actor.role;
    if (role !== "customer") {
      return res
        .status(403)
        .send({ error: "Only customer accounts can create bookings." });
    }

    // Booking attributes come from the rent page. Identity/role are taken
    // from the BetterAuth session forwarded by the Next.js route handler.
    const { equipmentId, startDate, endDate } = req.body || {};
    if (!ObjectId.isValid(equipmentId)) {
      return res.status(400).send({ error: "Invalid equipment id." });
    }

    const equipment = await equipments.findOne({
      _id: new ObjectId(equipmentId),
    });
    if (!equipment || String(equipment.status).toLowerCase() !== "approved") {
      return res
        .status(404)
        .send({ error: "This equipment is not available for booking." });
    }

    const available = Number(equipment.quantity) || 0;
    if (available < 1) {
      return res.status(409).send({ error: "This equipment is out of stock." });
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
      return res.status(400).send({ error: "Choose valid rental dates." });
    }
    if (startDay < today) {
      return res.status(400).send({ error: "Start date cannot be in the past." });
    }

    const legacyDays = Number(req.body?.days);
    const endDay =
      parsedEnd ??
      startDay + (Number.isInteger(legacyDays) ? Math.max(0, legacyDays - 1) : 0) * MS_PER_DAY;
    const days = Math.round((endDay - startDay) / MS_PER_DAY) + 1;
    const quantity = Number(req.body?.quantity ?? 1);
    if (!Number.isInteger(days) || days < 1 || days > 365) {
      return res.status(400).send({ error: "Choose a valid rental duration." });
    }
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > available) {
      return res
        .status(400)
        .send({ error: `Only ${available} unit(s) are available.` });
    }

    const start = new Date(startDay);
    const end = new Date(endDay);
    const price = Number(equipment.price) || 0;
    const subtotal = price * days * quantity;
    const serviceFee = Math.round(subtotal * 0.05);

    const result = await bookings.insertOne({
      equipmentId: String(equipmentId),
      equipmentName: equipment.name,
      equipmentImage: equipment.image || "",
      category: equipment.category || "",
      location: equipment.location || "",
      ownerId: String(equipment.ownerId || ""),
      ownerName: equipment.ownerName || "",
      ownerEmail: equipment.ownerEmail || "",
      customerId: account?._id?.toString() || actor.id,
      customerName: account?.name || actor.email,
      customerEmail: account?.email || actor.email,
      startDate: start,
      endDate: end,
      days,
      quantity,
      contactNumber: String(req.body?.contactNumber || "").trim(),
      deliveryAddress: String(req.body?.deliveryAddress || "").trim(),
      notes: String(req.body?.notes || "").trim(),
      price,
      subtotal,
      serviceFee,
      totalAmount: subtotal + serviceFee,
      paymentStatus: "unpaid",
      bookingStatus: "pending",
      createdAt: now,
      updatedAt: now,
    });

    res.status(201).send({
      ...toPublicBooking(await bookings.findOne({ _id: result.insertedId })),
    });
  } catch {
    res.status(500).send({ error: "Could not create the booking." });
  }
});

app.get("/bookings", async (req, res) => {
  try {
    const actor = actorFromHeaders(req);
    const account = await findOwner(actor.email);
    if (!account) return res.status(401).send({ error: "Sign in required." });
    const role = account.role || actor.role;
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
    const role = account.role || actor.role;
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
      const bookingId = event.data?.object?.metadata?.bookingId;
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
            stripeSessionId: event.data.object.id,
            status: "paid",
            createdAt: now,
          });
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
