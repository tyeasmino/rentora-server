import cors from "cors";
import "dotenv/config";
import express from "express";
import { MongoClient, ObjectId } from "mongodb";

const app = express();
const port = process.env.PORT || 5000;

// middleware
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

app.get("/", (req, res) => {
  res.send("Rentora server is running!");
});

app.get("/users", async (req, res) => {
  const cursor = users.find({});
  const result = await cursor.toArray();
  res.send(result);
});

// equipments related api
app.get("/equipments", async (req, res) => {
  const cursor = equipments.find({});
  const result = await cursor.toArray();
  res.send(result);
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
      return res.status(401).send({ error: "A logged-in account is required." });
    }

    const result = await equipments.find({ ownerEmail: owner.email }).toArray();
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
      return res.status(401).send({ error: "A logged-in owner account is required." });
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
      return res.status(401).send({ error: "A logged-in account is required." });
    }

    const id = new ObjectId(req.params.id);
    const existing = await equipments.findOne({ _id: id });
    if (!existing) {
      return res.status(404).send({ error: "Equipment not found." });
    }

    const isAdmin = req.body?.actorRole === "admin";
    if (existing.ownerEmail !== owner.email && !isAdmin) {
      return res.status(403).send({ error: "You can only edit your own equipment." });
    }

    const update = { updatedAt: new Date() };
    for (const field of editableFields) {
      if (req.body[field] !== undefined) update[field] = req.body[field];
    }
    if (isAdmin && req.body.status !== undefined) update.status = req.body.status;

    const result = await equipments.updateOne({ _id: id }, { $set: update });
    res.send(result);
  } catch {
    res.status(500).send({ error: "Could not update equipment." });
  }
});

app.listen(port, () => {
  console.log(`Example app listening on port ${port}`);
});
