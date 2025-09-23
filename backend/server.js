const express = require('express');
const cors = require('cors');
const http = require('http');
const socketIo = require('socket.io');
const os = require('os');

const app = express();
const server = http.createServer(app);
const io = socketIo(server, {
  cors: {
    // Allow any origin during development to support changing local IPs
    origin: '*',
    methods: ['GET', 'POST']
  }
});

const PORT = process.env.PORT || 3001;
const MAX_ROOM_SIZE = parseInt(process.env.MAX_ROOM_SIZE || '4', 10);
const MAX_MESSAGE_LENGTH = parseInt(process.env.MAX_MESSAGE_LENGTH || '2000', 10);
const MAX_HISTORY_PER_ROOM = parseInt(process.env.MAX_HISTORY_PER_ROOM || '200', 10);

// Middleware
app.use(cors());
app.use(express.json());

// Basic route
app.get('/', (req, res) => {
  res.json({ 
    message: 'WebRTC Backend Server is running!',
    timestamp: new Date().toISOString()
  });
});

// Health check endpoint
app.get('/health', (req, res) => {
  res.json({ status: 'OK', uptime: process.uptime() });
});

// Room info endpoint (small helper for clients/ops)
app.get('/rooms/:roomId', (req, res) => {
  const { roomId } = req.params;
  const count = rooms.get(roomId)?.size || 0;
  res.json({ roomId, count, capacity: MAX_ROOM_SIZE, full: count >= MAX_ROOM_SIZE });
});

// Chat history endpoint (stateless fetch)
app.get('/rooms/:roomId/messages', (req, res) => {
  const { roomId } = req.params;
  const messages = chatHistory.get(roomId) || [];
  res.json({ roomId, messages });
});

// Store rooms and users
const rooms = new Map();
// Store in-memory chat history per room (FIFO capped)
const chatHistory = new Map();

// Helper: check if two sockets share a common room
function shareRoom(idA, idB) {
  for (const [, members] of rooms) {
    if (members.has(idA) && members.has(idB)) return true;
  }
  return false;
}

// Helper: is a socket in a room
function inRoom(socketId, roomId) {
  const members = rooms.get(roomId);
  return !!(members && members.has(socketId));
}

// Helper: append a message to room history with capping
function appendRoomMessage(roomId, message) {
  if (!chatHistory.has(roomId)) chatHistory.set(roomId, []);
  const list = chatHistory.get(roomId);
  list.push(message);
  // Trim oldest if over capacity
  if (list.length > MAX_HISTORY_PER_ROOM) {
    list.splice(0, list.length - MAX_HISTORY_PER_ROOM);
  }
}

// Helper: generate a lightweight unique-ish id for messages
function genId() {
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 9);
}

// Socket.io for real-time communication (WebRTC signaling with rooms)
io.on('connection', (socket) => {
  console.log('A user connected:', socket.id);

  // Handle joining a room
  socket.on('join-room', (roomId) => {
    if (!roomId) return;

    // Initialize room if it doesn't exist
    if (!rooms.has(roomId)) {
      rooms.set(roomId, new Set());
    }

    const room = rooms.get(roomId);

    // Prevent duplicate joins
    if (room.has(socket.id)) {
      const peers = Array.from(room).filter(id => id !== socket.id);
      socket.emit('joined-room', { roomId, peers, count: room.size, capacity: MAX_ROOM_SIZE });
      return;
    }

    // Enforce capacity BEFORE joining the Socket.IO room
    if (room.size >= MAX_ROOM_SIZE) {
      socket.emit('room-full', { roomId, max: MAX_ROOM_SIZE });
      return;
    }

    // Add to our room registry and join the Socket.IO room
    room.add(socket.id);
    socket.join(roomId);

    console.log(`User ${socket.id} joined room ${roomId} (${room.size}/${MAX_ROOM_SIZE})`);

    // Notify others in the room that a new user joined
    socket.to(roomId).emit('user-joined', socket.id);

    // Send list of existing users to the new user
    const existingUsers = Array.from(room).filter(id => id !== socket.id);
    socket.emit('existing-users', existingUsers);

    // Optional: confirmation payload
    socket.emit('joined-room', { roomId, peers: existingUsers, count: room.size, capacity: MAX_ROOM_SIZE });

  // Send recent chat history to the new user
  const history = chatHistory.get(roomId) || [];
  socket.emit('chat-history', { roomId, messages: history });
  });

  // Handle WebRTC signaling messages with room support
  socket.on('offer', (data) => {
    if (!data?.target || !shareRoom(socket.id, data.target)) return;
    socket.to(data.target).emit('offer', {
      sdp: data.sdp,
      sender: socket.id
    });
  });

  socket.on('answer', (data) => {
    if (!data?.target || !shareRoom(socket.id, data.target)) return;
    socket.to(data.target).emit('answer', {
      sdp: data.sdp,
      sender: socket.id
    });
  });

  socket.on('ice-candidate', (data) => {
    if (!data?.target || !shareRoom(socket.id, data.target)) return;
    socket.to(data.target).emit('ice-candidate', {
      candidate: data.candidate,
      sender: socket.id
    });
  });

  // Relay media state (camera/mic) updates to room peers
  socket.on('media-state', (data) => {
    const { roomId, videoEnabled, audioEnabled } = data || {};
    if (!roomId) return;
    socket.to(roomId).emit('peer-media-state', {
      sender: socket.id,
      videoEnabled,
      audioEnabled
    });
  });

  // Chat: room broadcast message
  socket.on('send-message', (data) => {
    const { roomId, text } = data || {};
    if (typeof roomId !== 'string' || typeof text !== 'string') return;
    const trimmed = text.trim();
    if (!trimmed) return;
    if (!inRoom(socket.id, roomId)) return; // must be a room member

    // Enforce length limits
    const safeText = trimmed.slice(0, MAX_MESSAGE_LENGTH);

    const message = {
      id: genId(),
      roomId,
      sender: socket.id,
      text: safeText,
      ts: Date.now(),
      type: 'room'
    };

    appendRoomMessage(roomId, message);
    io.to(roomId).emit('chat-message', message);
  });

  // Chat: typing indicator inside a room
  socket.on('typing', (data) => {
    const { roomId, isTyping } = data || {};
    if (typeof roomId !== 'string') return;
    if (!inRoom(socket.id, roomId)) return;
    // Broadcast to everyone in the room except the sender
    socket.broadcast.to(roomId).emit('user-typing', { sender: socket.id, roomId, isTyping: !!isTyping });
  });

  // Handle leaving room
  socket.on('leave-room', (roomId) => {
    socket.leave(roomId);
    if (rooms.has(roomId)) {
      const room = rooms.get(roomId);
      room.delete(socket.id);
      if (room.size === 0) {
        rooms.delete(roomId);
        // Clean up chat history when room becomes empty
        if (chatHistory.has(roomId)) {
          chatHistory.delete(roomId);
          console.log(`Deleted chat history for empty room ${roomId}`);
        }
      }
    }
    socket.to(roomId).emit('user-left', socket.id);
    console.log(`User ${socket.id} left room ${roomId}`);
  });

  socket.on('disconnect', () => {
    console.log('User disconnected:', socket.id);
    
    // Remove user from all rooms
    rooms.forEach((room, roomId) => {
      if (room.has(socket.id)) {
        room.delete(socket.id);
        socket.to(roomId).emit('user-left', socket.id);
        if (room.size === 0) {
          rooms.delete(roomId);
          // Clean up chat history when room becomes empty
          if (chatHistory.has(roomId)) {
            chatHistory.delete(roomId);
            console.log(`Deleted chat history for empty room ${roomId}`);
          }
        }
      }
    });

    // Cleanup user metadata - no longer needed since we removed userMeta
  });
});function getLocalIPs() {
  const nets = os.networkInterfaces();
  const results = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      // Skip internal and non-IPv4 addresses
      if (net.family === 'IPv4' && !net.internal) {
        results.push(net.address);
      }
    }
  }
  return results;
}

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Server is running on port ${PORT}`);
  console.log(`Local access: http://localhost:${PORT}`);
  const ips = getLocalIPs();
  if (ips.length) {
    ips.forEach(ip => console.log(`Network access: http://${ip}:${PORT}`));
  } else {
    console.log('No external IPv4 address detected.');
  }
  console.log(`Visit http://localhost:${PORT} to test the server`);
});