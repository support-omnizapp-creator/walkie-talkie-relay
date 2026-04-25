/**
 * server/index.js  —  WalkieTalkie Relay Server
 *
 * A lightweight Node.js HTTP server that brokers audio clips between two
 * Zepp OS watch users who share the same room code.
 *
 * Endpoints:
 *   POST /join      { roomCode, deviceId }
 *                   → { ok: true, peerPresent: bool }
 *
 *   POST /send      { roomCode, deviceId, audio: <base64 opus> }
 *                   → { ok: true }
 *
 *   GET  /receive   ?roomCode=XXX&deviceId=YYY
 *                   → { audio: <base64 opus> | null }
 *
 *   GET  /health    → { ok: true }
 *
 * Deployment:
 *   Any Node.js host works (Railway, Render, Fly.io, a VPS, etc.).
 *   Set the PORT environment variable if needed (default 3000).
 *
 *   npm install   (installs express and cors)
 *   node index.js
 */

'use strict'

const http = require('http')
const express = require('express')
const cors = require('cors')

const app = express()
app.use(cors())
app.use(express.json({ limit: '2mb' }))  // Opus clips are small; 2 MB is generous

// ── In-memory room store ──────────────────────────────────────────────────
//
// rooms = {
//   [roomCode]: {
//     devices: Set<deviceId>,
//     // Pending audio queue: keyed by the RECIPIENT device id.
//     // Each value is an array of base64 audio strings (FIFO).
//     queue: { [deviceId]: string[] }
//   }
// }
//
// Rooms are cleaned up after ROOM_TTL_MS of inactivity.

const rooms = new Map()
const ROOM_TTL_MS = 10 * 60 * 1000  // 10 minutes

function getOrCreateRoom(roomCode) {
  if (!rooms.has(roomCode)) {
    rooms.set(roomCode, {
      devices: new Set(),
      queue: {},
      lastActivity: Date.now()
    })
  }
  const room = rooms.get(roomCode)
  room.lastActivity = Date.now()
  return room
}

// Periodically evict stale rooms
setInterval(() => {
  const now = Date.now()
  for (const [code, room] of rooms.entries()) {
    if (now - room.lastActivity > ROOM_TTL_MS) {
      console.log(`[relay] evicting stale room ${code}`)
      rooms.delete(code)
    }
  }
}, 60_000)

// ── Validation helpers ────────────────────────────────────────────────────

function isValidCode(s) {
  return typeof s === 'string' && s.length >= 2 && s.length <= 32
}

// ── Routes ────────────────────────────────────────────────────────────────

// Health check
app.get('/health', (_req, res) => {
  res.json({ ok: true, rooms: rooms.size })
})

/**
 * POST /join
 * Body: { roomCode: string, deviceId: string }
 *
 * Registers a device in a room.  Returns whether a peer is already present.
 */
app.post('/join', (req, res) => {
  const { roomCode, deviceId } = req.body

  if (!isValidCode(roomCode) || !isValidCode(deviceId)) {
    return res.status(400).json({ ok: false, error: 'Invalid roomCode or deviceId' })
  }

  const room = getOrCreateRoom(roomCode)
  room.devices.add(deviceId)

  // Ensure this device has a queue slot
  if (!room.queue[deviceId]) {
    room.queue[deviceId] = []
  }

  const peerPresent = room.devices.size >= 2

  console.log(`[relay] ${deviceId} joined room ${roomCode} (${room.devices.size} device(s))`)
  res.json({ ok: true, peerPresent, deviceCount: room.devices.size })
})

/**
 * POST /send
 * Body: { roomCode: string, deviceId: string, audio: string (base64) }
 *
 * Stores the audio clip in the queue of every OTHER device in the room.
 */
app.post('/send', (req, res) => {
  const { roomCode, deviceId, audio } = req.body

  if (!isValidCode(roomCode) || !isValidCode(deviceId)) {
    return res.status(400).json({ ok: false, error: 'Invalid roomCode or deviceId' })
  }

  if (typeof audio !== 'string' || audio.length === 0) {
    return res.status(400).json({ ok: false, error: 'Missing audio data' })
  }

  // Rough size guard: ~1.5 MB base64 ≈ ~1.1 MB binary
  if (audio.length > 1_500_000) {
    return res.status(413).json({ ok: false, error: 'Audio clip too large (max ~1 MB)' })
  }

  const room = rooms.get(roomCode)
  if (!room) {
    return res.status(404).json({ ok: false, error: 'Room not found — join first' })
  }

  room.lastActivity = Date.now()

  let delivered = 0
  for (const peerId of room.devices) {
    if (peerId === deviceId) continue  // don't echo back to sender
    if (!room.queue[peerId]) room.queue[peerId] = []
    room.queue[peerId].push(audio)
    delivered++
  }

  console.log(`[relay] ${deviceId} sent audio to ${delivered} peer(s) in room ${roomCode}`)
  res.json({ ok: true, delivered })
})

/**
 * GET /receive?roomCode=XXX&deviceId=YYY
 *
 * Returns the oldest pending audio clip for this device, or null if none.
 */
app.get('/receive', (req, res) => {
  const { roomCode, deviceId } = req.query

  if (!isValidCode(roomCode) || !isValidCode(deviceId)) {
    return res.status(400).json({ ok: false, error: 'Invalid roomCode or deviceId' })
  }

  const room = rooms.get(roomCode)
  if (!room) {
    return res.json({ audio: null })
  }

  room.lastActivity = Date.now()

  const queue = room.queue[deviceId]
  if (!queue || queue.length === 0) {
    // Return peer count so client knows if someone else is in the room
    const peerCount = room.devices.size - 1
    return res.json({ audio: null, peerCount })
  }

  const audio = queue.shift()  // FIFO — take the oldest clip
  const peerCount = room.devices.size - 1
  res.json({ audio, peerCount })
})

// ── Start server ──────────────────────────────────────────────────────────

const PORT = process.env.PORT || 3000
const server = http.createServer(app)

server.listen(PORT, () => {
  console.log(`[relay] WalkieTalkie relay server listening on port ${PORT}`)
})

module.exports = app  // for testing
