# WebRTC Video Chat App

A modern video chat and messaging app using React, TypeScript, Tailwind CSS, Node.js, Express, and Socket.IO.

## Prerequisites
- Node.js (v18+ recommended)
- npm (comes with Node.js)

## Folder Structure
- `backend/` — Node.js + Express + Socket.IO server
- `frontend/` — React + Vite + Tailwind CSS client

## Setup Instructions

### 1. Clone the repository
If you haven't already:
```powershell
# Replace with your repo URL if needed
git clone https://github.com/shayanhtml/Video-Chat-App
cd webrtc
```

### 2. Install dependencies
#### Backend
```powershell
cd backend
npm install
```
#### Frontend
```powershell
cd ../frontend
npm install
```

### 3. Start the servers
#### Backend (API + WebSocket)
```powershell
cd ../backend
npm start
# or
node server.js
```
#### Frontend (React app)
```powershell
cd ../frontend
npm run dev
```

## Usage
- Enter a room ID and join to start a video chat.
- Share the same room ID with friends to connect.
- Use the chat sidebar for messaging and typing indicators.

## Tech Stack
- Frontend: React, TypeScript, Vite, Tailwind CSS
- Backend: Node.js, Express, Socket.IO
- Real-time: WebRTC for video/audio, Socket.IO for messaging

