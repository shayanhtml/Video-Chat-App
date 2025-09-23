import { useEffect, useRef, useState, useCallback, memo, type JSX } from 'react';
import { io, type Socket } from 'socket.io-client';

type MediaState = {
  videoEnabled: boolean;
  audioEnabled: boolean;
};

type MediaStateMap = Record<string, MediaState>;
type PCMap = Record<string, RTCPeerConnection>;
type StreamMap = Record<string, MediaStream>;

type OfferAnswerData = {
  sender: string;
  sdp: RTCSessionDescriptionInit;
};

type IceCandidateData = {
  sender: string;
  candidate?: RTCIceCandidateInit;
};

type PeerMediaState = {
  sender: string;
  videoEnabled?: boolean;
  audioEnabled?: boolean;
};

type ChatMessage = {
  id: string;
  roomId: string;
  sender: string;
  text: string;
  ts: number;
  type: 'room';
};

type TypingUser = {
  sender: string;
  roomId: string;
  isTyping: boolean;
};

// Memoized bare video element to avoid unnecessary re-renders
const MemoVideo = memo(
  (
    {
      innerRef,
      className,
      muted = false,
    }: {
      innerRef: (el: HTMLVideoElement | null) => void;
      className?: string;
      muted?: boolean;
    }
  ) => (
    <video ref={innerRef} autoPlay playsInline muted={muted} className={className} />
  ),
  (prev, next) => prev.className === next.className && prev.muted === next.muted
);

const TypingIndicators = memo(({ typingUsers }: { typingUsers: string[] }) => {
  if (typingUsers.length === 0) return null;
  return (
    <div className="flex justify-start">
      <div className="bg-white/80 border border-slate-200/50 rounded-2xl px-4 py-3 shadow-sm">
        <div className="flex items-center gap-2">
          <div className="flex gap-1">
            <div className="w-2 h-2 bg-slate-400 rounded-full animate-bounce"></div>
            <div className="w-2 h-2 bg-slate-400 rounded-full animate-bounce" style={{ animationDelay: '0.1s' }}></div>
            <div className="w-2 h-2 bg-slate-400 rounded-full animate-bounce" style={{ animationDelay: '0.2s' }}></div>
          </div>
          <span className="text-xs text-slate-500">
            {typingUsers.length === 1 ? 'Someone is typing...' : `${typingUsers.length} people are typing...`}
          </span>
        </div>
      </div>
    </div>
  );
});

const VideoChat = (): JSX.Element => {
  const [roomId, setRoomId] = useState<string>('');
  const [isInRoom, setIsInRoom] = useState<boolean>(false);
  const [isConnected, setIsConnected] = useState<boolean>(false);
  const [remoteUsers, setRemoteUsers] = useState<string[]>([]);
  const [remoteMediaState, setRemoteMediaState] = useState<MediaStateMap>({});
  const [error, setError] = useState<string>('');
  const [isVideoEnabled, setIsVideoEnabled] = useState<boolean>(true);
  const [isAudioEnabled, setIsAudioEnabled] = useState<boolean>(true);
  
  // Chat state
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [newMessage, setNewMessage] = useState<string>('');
  const [typingUsers, setTypingUsers] = useState<string[]>([]);
  const [showChat, setShowChat] = useState<boolean>(false);
  const [unreadCount, setUnreadCount] = useState<number>(0);

  // Throttled typing update to prevent frequent re-renders
  const updateTypingUsers = useCallback((sender: string, isTyping: boolean) => {
    // Clear any existing timeout for this user
    if (typingUpdateTimeoutRef.current[sender]) {
      clearTimeout(typingUpdateTimeoutRef.current[sender]);
    }
    
    if (isTyping) {
      // Immediately add user to typing list
      setTypingUsers((prev) => prev.includes(sender) ? prev : [...prev, sender]);
      
      // Auto-remove after 3 seconds if no stop signal received
      typingUpdateTimeoutRef.current[sender] = window.setTimeout(() => {
        setTypingUsers((prev) => prev.filter(id => id !== sender));
        delete typingUpdateTimeoutRef.current[sender];
      }, 3000);
    } else {
      // Remove user from typing list
      setTypingUsers((prev) => prev.filter(id => id !== sender));
      delete typingUpdateTimeoutRef.current[sender];
    }
  }, []);

  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteVideoRefs = useRef<Record<string, HTMLVideoElement | null>>({});
  const socketRef = useRef<Socket | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const peerConnectionsRef = useRef<PCMap>({});
  const remoteStreamsRef = useRef<StreamMap>({});
  const chatMessagesRef = useRef<HTMLDivElement | null>(null);
  const typingTimeoutRef = useRef<number | null>(null);
  const typingUpdateTimeoutRef = useRef<Record<string, number>>({});

  // Ensure local preview attaches when the element mounts (stable ref callback)
  const setLocalVideoEl = useCallback((el: HTMLVideoElement | null) => {
    localVideoRef.current = el;
    if (el && localStreamRef.current) {
      try {
        el.muted = true;
        attachStreamToVideo(el, localStreamRef.current);
      } catch {
        // no-op
      }
    }
  }, []);

  // WebRTC configuration
  const configuration: RTCConfiguration = {
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
    ],
  };

  useEffect(() => {
    // Initialize socket connection - same-origin path so HTTPS + proxy works
    // Vite proxy maps /socket.io to backend at :3001
    socketRef.current = io('/', { transports: ['websocket', 'polling'], path: '/socket.io' });

    socketRef.current.on('connect', () => {
      setIsConnected(true);
      console.log('Connected to server');
    });

    socketRef.current.on('disconnect', () => {
      setIsConnected(false);
      console.log('Disconnected from server');
    });

    // Optional: server confirmation with current occupancy
    socketRef.current.on('joined-room', (payload: { roomId: string; peers: string[]; count: number; capacity: number }) => {
      console.log(`Joined room ${payload.roomId} (${payload.count}/${payload.capacity})`);
      // No state change needed here as we already process 'existing-users'.
    });

    // Handle capacity error from server
    socketRef.current.on('room-full', (payload: { roomId: string; max: number }) => {
      console.warn(`Room ${payload.roomId} is full (max ${payload.max})`);
      setError(`Room is full (max ${payload.max} users). Try another room.`);
      setIsInRoom(false);
      // Roll back local media preview started during attempted join
      if (localStreamRef.current) {
        localStreamRef.current.getTracks().forEach((t) => t.stop());
        localStreamRef.current = null;
      }
      if (localVideoRef.current) {
        localVideoRef.current.srcObject = null;
      }
    });

    socketRef.current.on('user-joined', (userId: string) => {
      console.log('User joined:', userId);
      setRemoteUsers((prev) => {
        // Prevent duplicates
        if (prev.includes(userId)) return prev;
        return [...prev, userId];
      });
      // Initialize media state for new user as unknown (assume true by default)
      setRemoteMediaState((prev) => ({ ...prev, [userId]: { videoEnabled: true, audioEnabled: true } }));
      createPeerConnection(userId, true).catch((e) => console.error(e));
    });

    socketRef.current.on('existing-users', (users: string[]) => {
      console.log('Existing users:', users);
      setRemoteUsers(users);
      setRemoteMediaState((prev) => {
        const next: MediaStateMap = { ...prev };
        users.forEach((u) => {
          if (!next[u]) next[u] = { videoEnabled: true, audioEnabled: true };
        });
        return next;
      });
      users.forEach((userId) => void createPeerConnection(userId, false));
    });

    socketRef.current.on('offer', async (data: OfferAnswerData) => {
      console.log('Received offer from:', data.sender);
      const peerConnection = peerConnectionsRef.current[data.sender];
      if (peerConnection) {
        try {
          await peerConnection.setRemoteDescription(data.sdp);
          const answer = await peerConnection.createAnswer();
          await peerConnection.setLocalDescription(answer);

          socketRef.current?.emit('answer', {
            target: data.sender,
            sdp: answer,
          });
        } catch (err) {
          console.error('Error handling offer:', err);
          setError('Failed to handle offer');
        }
      }
    });

    socketRef.current.on('answer', async (data: OfferAnswerData) => {
      console.log('Received answer from:', data.sender);
      const peerConnection = peerConnectionsRef.current[data.sender];
      if (peerConnection) {
        try {
          await peerConnection.setRemoteDescription(data.sdp);
        } catch (err) {
          console.error('Error handling answer:', err);
          setError('Failed to handle answer');
        }
      }
    });

    socketRef.current.on('ice-candidate', async (data: IceCandidateData) => {
      console.log('Received ICE candidate from:', data.sender);
      const peerConnection = peerConnectionsRef.current[data.sender];
      if (peerConnection && data.candidate) {
        try {
          await peerConnection.addIceCandidate(data.candidate);
        } catch (err) {
          console.error('Error adding ICE candidate:', err);
        }
      }
    });

    socketRef.current.on('user-left', (userId: string) => {
      console.log('User left:', userId);
      setRemoteUsers((prev) => prev.filter((id) => id !== userId));
      setRemoteMediaState((prev) => {
        const next = { ...prev } as MediaStateMap;
        delete next[userId];
        return next;
      });

      // Clean up peer connection for the user who left
      if (peerConnectionsRef.current[userId]) {
        peerConnectionsRef.current[userId].close();
        delete peerConnectionsRef.current[userId];
      }

      // Clean up remote stream
      if (remoteStreamsRef.current[userId]) {
        delete remoteStreamsRef.current[userId];
      }

      // Clean up remote video ref
      if (remoteVideoRefs.current[userId]) {
        delete remoteVideoRefs.current[userId];
      }

      // Update remote video display
      updateRemoteVideoDisplay();
    });

    // Chat event handlers
    socketRef.current.on('chat-history', (data: { roomId: string; messages: ChatMessage[] }) => {
      console.log('Received chat history:', data.messages.length, 'messages');
      setMessages(data.messages);
    });

    socketRef.current.on('chat-message', (message: ChatMessage) => {
      console.log('Received chat message:', message);
      setMessages((prev) => [...prev, message]);
      
      // Only increment unread count for messages from remote users (not local user)
      // and only if chat is not visible
      if (!showChat && message.sender !== socketRef.current?.id) {
        setUnreadCount((prev) => prev + 1);
      }
    });

    socketRef.current.on('user-typing', (data: TypingUser) => {
      const { sender, isTyping } = data;
      if (!sender) return;
      
      updateTypingUsers(sender, !!isTyping);
    });

    return () => {
      if (socketRef.current) {
        socketRef.current.disconnect();
      }
      if (localStreamRef.current) {
        localStreamRef.current.getTracks().forEach((track) => track.stop());
      }
      // Clean up typing timeouts
      Object.values(typingUpdateTimeoutRef.current).forEach(timeout => clearTimeout(timeout));
      typingUpdateTimeoutRef.current = {};
      // Close all peer connections
      Object.values(peerConnectionsRef.current).forEach((pc) => {
        pc.close();
      });
      peerConnectionsRef.current = {};
      remoteStreamsRef.current = {};
    };
  }, []);

  // Listen for peers' media-state updates
  useEffect(() => {
    if (!socketRef.current) return;
    const handler = (data: PeerMediaState) => {
      const { sender, videoEnabled, audioEnabled } = data || {};
      if (!sender) return;
      setRemoteMediaState((prev) => ({
        ...prev,
        [sender]: {
          videoEnabled: typeof videoEnabled === 'boolean' ? videoEnabled : prev[sender]?.videoEnabled ?? true,
          audioEnabled: typeof audioEnabled === 'boolean' ? audioEnabled : prev[sender]?.audioEnabled ?? true,
        },
      }));
    };
    socketRef.current.on('peer-media-state', handler);
    return () => {
      socketRef.current?.off('peer-media-state', handler);
    };
  }, []);

  // Helper function to update remote video displays
  const updateRemoteVideoDisplay = (): void => {
    // Attach each remote stream to its corresponding video element
    Object.entries(remoteStreamsRef.current).forEach(([userId, stream]) => {
      const videoEl = remoteVideoRefs.current[userId];
      if (videoEl && stream) {
        attachStreamToVideo(videoEl, stream);
      }
    });
  };

  // Helper to set video ref for a user - return a stable callback per userId
  const remoteRefCallbacks = useRef<Record<string, (el: HTMLVideoElement | null) => void>>({});
  const setRemoteVideoRef = useCallback((userId: string) => {
    if (!remoteRefCallbacks.current[userId]) {
      remoteRefCallbacks.current[userId] = (el: HTMLVideoElement | null) => {
        remoteVideoRefs.current[userId] = el;
        if (el && remoteStreamsRef.current[userId]) {
          attachStreamToVideo(el, remoteStreamsRef.current[userId] as MediaStream);
        }
      };
    }
    return remoteRefCallbacks.current[userId];
  }, []);

  // Ensure a MediaStream attaches and starts playing on a video element
  const attachStreamToVideo = (videoEl: HTMLVideoElement | null, stream: MediaStream): void => {
    if (!videoEl) return;
    try {
      // Avoid reassigning the same stream to prevent flicker
      const current = videoEl.srcObject as MediaStream | null;
      if (current !== stream) {
        videoEl.srcObject = stream;
      }
      // iOS/Safari/Chrome sometimes need an explicit play() after metadata
      const tryPlay = () => videoEl.play().catch(() => {});
      if (videoEl.readyState >= 2) {
        tryPlay();
      } else {
        videoEl.onloadedmetadata = () => tryPlay();
      }
    } catch {
      // no-op
    }
  };

  const createPeerConnection = async (userId: string, isInitiator: boolean): Promise<void> => {
    try {
      console.log(`Creating peer connection with ${userId}, isInitiator: ${isInitiator}`);

      // Don't create duplicate connections
      if (peerConnectionsRef.current[userId]) {
        console.log(`Peer connection with ${userId} already exists`);
        return;
      }

      const peerConnection = new RTCPeerConnection(configuration);
      peerConnectionsRef.current[userId] = peerConnection;

      // Add local stream to peer connection
      if (localStreamRef.current) {
        localStreamRef.current.getTracks().forEach((track) => {
          console.log(`Adding ${track.kind} track to peer connection with ${userId}`);
          // localStreamRef.current is non-null here
          peerConnection.addTrack(track, localStreamRef.current as MediaStream);
        });
      }

      // Handle remote stream
      peerConnection.ontrack = (event: RTCTrackEvent) => {
        console.log(`Received remote stream from ${userId}`);
        if (event.streams && event.streams[0]) {
          remoteStreamsRef.current[userId] = event.streams[0];
          updateRemoteVideoDisplay();
          // Ensure local preview keeps playing on browsers that pause it on new tracks
          if (localVideoRef.current && localStreamRef.current) {
            attachStreamToVideo(localVideoRef.current, localStreamRef.current);
          }
        }
      };

      // Handle ICE candidates
      peerConnection.onicecandidate = (event: RTCPeerConnectionIceEvent) => {
        if (event.candidate) {
          console.log(`Sending ICE candidate to ${userId}`);
          socketRef.current?.emit('ice-candidate', {
            target: userId,
            candidate: event.candidate,
          });
        }
      };

      // Handle connection state changes
      peerConnection.onconnectionstatechange = () => {
        console.log(`Connection state with ${userId}: ${peerConnection.connectionState}`);
        if (peerConnection.connectionState === 'failed') {
          console.log(`Connection failed with ${userId}, attempting to reconnect...`);
          // Could implement reconnection logic here
        }
      };

      // Create offer if initiator
      if (isInitiator) {
        console.log(`Creating offer for ${userId}`);
        const offer = await peerConnection.createOffer({
          offerToReceiveAudio: true,
          offerToReceiveVideo: true,
        });
        await peerConnection.setLocalDescription(offer);

        socketRef.current?.emit('offer', {
          target: userId,
          sdp: offer,
        });
      }
    } catch (err) {
      console.error('Error creating peer connection:', err);
      setError('Failed to create peer connection');
    }
  };

  const startLocalVideo = async (): Promise<MediaStream> => {
    try {
      console.log('Requesting camera and microphone access...');
      const constraints: MediaStreamConstraints = {
        video: { facingMode: 'user' },
        audio: true,
      };
      const stream = await navigator.mediaDevices.getUserMedia(constraints);

      console.log('Got media stream:', stream);
      localStreamRef.current = stream;

      // If the local video element is mounted, attach now; otherwise the ref callback will attach on mount
      if (localVideoRef.current) {
        localVideoRef.current.muted = true;
        attachStreamToVideo(localVideoRef.current, stream);
        console.log('Local video stream set');
      }

      return stream;
    } catch (err: unknown) {
      console.error('Error accessing media devices:', err);
      let message = 'Failed to access camera/microphone.';
      if (!window.isSecureContext && window.location.hostname !== 'localhost') {
        message = 'Camera/mic blocked: use HTTPS or localhost. Open the app via https:// or run both users on localhost.';
      } else if (err && typeof err === 'object' && 'name' in err && (err as any).name === 'NotAllowedError') {
        message = 'Permission denied: please allow camera and microphone access in your browser settings.';
      } else if (err && typeof err === 'object' && 'name' in err && (err as any).name === 'NotFoundError') {
        message = 'No camera/microphone found. Check device connections.';
      } else if (err && typeof err === 'object' && 'name' in err && (err as any).name === 'NotReadableError') {
        message = 'Camera or mic is in use by another application.';
      }
      setError(message);
      throw err;
    }
  };

  const joinRoom = async (): Promise<void> => {
    if (!roomId.trim()) {
      setError('Please enter a room ID');
      return;
    }

    if (!isConnected) {
      setError('Not connected to server');
      return;
    }

    // Browser security: camera/mic requires secure context (HTTPS) except on localhost
    if (!window.isSecureContext && window.location.hostname !== 'localhost') {
      setError('This browser blocks camera/mic on HTTP. Use HTTPS (recommended) or test on localhost.');
      return;
    }

    try {
      await startLocalVideo();
      socketRef.current?.emit('join-room', roomId);
      setIsInRoom(true);
      setError('');
    } catch {
      // startLocalVideo sets a specific error; keep it
    }
  };

  const leaveRoom = (): void => {
    console.log('Leaving room...');

    if (socketRef.current && roomId) {
      socketRef.current.emit('leave-room', roomId);
    }

    // Stop all local stream tracks
    if (localStreamRef.current) {
      localStreamRef.current.getTracks().forEach((track) => {
        console.log(`Stopping ${track.kind} track`);
        track.stop();
      });
      localStreamRef.current = null;
    }

    // Close all peer connections
    Object.entries(peerConnectionsRef.current).forEach(([userId, pc]) => {
      console.log(`Closing peer connection with ${userId}`);
      pc.close();
    });
    peerConnectionsRef.current = {};
    remoteStreamsRef.current = {};

    // Clear video elements
    if (localVideoRef.current) {
      localVideoRef.current.srcObject = null;
    }

    // Clear all remote video elements
    Object.values(remoteVideoRefs.current).forEach((videoEl) => {
      if (videoEl) {
        videoEl.srcObject = null;
      }
    });
    remoteVideoRefs.current = {};

    setIsInRoom(false);
    setRemoteUsers([]);
    setError('');
    
    // Reset chat state
    setMessages([]);
    setShowChat(false);
    setUnreadCount(0);
    setTypingUsers([]);
  };

  // Chat functions
  const sendMessage = (): void => {
    if (!newMessage.trim() || !socketRef.current || !isInRoom) return;
    
    socketRef.current.emit('send-message', { roomId, text: newMessage.trim() });
    setNewMessage('');
    
    // Stop typing indicator
    if (typingTimeoutRef.current) {
      clearTimeout(typingTimeoutRef.current);
      typingTimeoutRef.current = null;
    }
    socketRef.current.emit('typing', { roomId, isTyping: false });
  };

  const handleTyping = (text: string): void => {
    setNewMessage(text);
    
    if (!socketRef.current || !isInRoom) return;
    
    // Send typing indicator
    socketRef.current.emit('typing', { roomId, isTyping: true });
    
    // Clear previous timeout
    if (typingTimeoutRef.current) {
      clearTimeout(typingTimeoutRef.current);
    }
    
    // Stop typing after 1 second of inactivity
    typingTimeoutRef.current = window.setTimeout(() => {
      socketRef.current?.emit('typing', { roomId, isTyping: false });
    }, 1000);
  };

  const toggleChat = (): void => {
    setShowChat(!showChat);
    if (!showChat) {
      setUnreadCount(0);
    }
  };

  const formatMessageTime = (timestamp: number): string => {
    const date = new Date(timestamp);
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  };

  const scrollToBottom = (): void => {
    if (chatMessagesRef.current) {
      chatMessagesRef.current.scrollTop = chatMessagesRef.current.scrollHeight;
    }
  };

  // Auto-scroll chat to bottom when new messages arrive
  useEffect(() => {
    scrollToBottom();
  }, [messages]);

  // Reset chat when leaving room
  useEffect(() => {
    if (!isInRoom) {
      setMessages([]);
      setShowChat(false);
      setUnreadCount(0);
      setTypingUsers([]);
      // Clean up typing timeouts when leaving room
      Object.values(typingUpdateTimeoutRef.current).forEach(timeout => clearTimeout(timeout));
      typingUpdateTimeoutRef.current = {};
    }
  }, [isInRoom]);

  const toggleVideo = (): void => {
    if (localStreamRef.current) {
      const videoTrack = localStreamRef.current.getVideoTracks()[0];
      if (videoTrack) {
        videoTrack.enabled = !videoTrack.enabled;
        setIsVideoEnabled(videoTrack.enabled);
        // Inform peers in the room
        if (isInRoom) {
          socketRef.current?.emit('media-state', { roomId, videoEnabled: videoTrack.enabled });
        }
      }
    }
  };

  const toggleAudio = (): void => {
    if (localStreamRef.current) {
      const audioTrack = localStreamRef.current.getAudioTracks()[0];
      if (audioTrack) {
        audioTrack.enabled = !audioTrack.enabled;
        setIsAudioEnabled(audioTrack.enabled);
        // Inform peers in the room
        if (isInRoom) {
          socketRef.current?.emit('media-state', { roomId, audioEnabled: audioTrack.enabled });
        }
      }
    }
  };

  if (!isInRoom) {
    return (
      <div className="min-h-screen bg-gradient-to-br from-slate-50 to-slate-100 flex items-center justify-center p-6">
        <div className="w-full max-w-lg">
          {/* Main Card */}
          <div className="bg-white/70 backdrop-blur-xl border border-white/20 rounded-3xl p-8 shadow-xl shadow-slate-200/50">
            {/* Header */}
            <div className="text-center mb-8">
              <div className="w-16 h-16 bg-[#FFC76D] rounded-2xl flex items-center justify-center mx-auto mb-4">
                <svg className="w-8 h-8 text-[#14171F]" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 10l4.553-2.276A1 1 0 0121 8.618v6.764a1 1 0 01-1.447.894L15 14M5 18h8a2 2 0 002-2V8a2 2 0 00-2-2H5a2 2 0 00-2 2v8a2 2 0 002 2z" />
                </svg>
              </div>
              <h1 className="text-3xl font-semibold text-slate-800 mb-2">Video Chat</h1>
              <p className="text-slate-500">Connect with friends instantly</p>
            </div>

            {/* Connection Status */}
            <div className="mb-8">
              <div className={`relative p-4 rounded-2xl transition-all duration-300 ${
                isConnected 
                  ? 'bg-gradient-to-r from-[#C7F4C2]/20 to-[#C7F4C2]/10 border border-[#C7F4C2]/30' 
                  : 'bg-gradient-to-r from-red-50 to-red-50/50 border border-red-200/50'
              }`}>
                <div className="flex items-center justify-center gap-3">
                  <div className={`relative w-3 h-3 rounded-full ${isConnected ? 'bg-[#C7F4C2]' : 'bg-red-400'}`}>
                    {isConnected && (
                      <div className="absolute inset-0 bg-[#C7F4C2] rounded-full animate-ping opacity-75"></div>
                    )}
                  </div>
                  <span className={`font-medium ${isConnected ? 'text-slate-700' : 'text-red-600'}`}>
                    {isConnected ? 'Connected to server' : 'Disconnected from server'}
                  </span>
                </div>
              </div>
            </div>

            {/* Room Input */}
            <div className="mb-8">
              <label className="block text-slate-700 text-sm font-semibold mb-4">
                Room ID
              </label>
              <div className="relative">
                <input
                  type="text"
                  value={roomId}
                  onChange={(e) => setRoomId(e.target.value)}
                  placeholder="Enter room ID"
                  className="w-full px-6 py-4 bg-white/50 border border-slate-200/50 rounded-2xl focus:outline-none focus:ring-2 focus:ring-[#BFB5FF]/50 focus:border-[#BFB5FF]/50 focus:bg-white/80 transition-all duration-300 text-slate-700 placeholder-slate-400"
                  onKeyPress={(e) => e.key === 'Enter' && void joinRoom()}
                />
                <div className="absolute inset-y-0 right-4 flex items-center pointer-events-none">
                  <svg className="w-5 h-5 text-slate-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 7h.01M7 3h5c.512 0 1.024.195 1.414.586l7 7a2 2 0 010 2.828l-7 7a.997.997 0 01-1.414 0l-7-7A1.997 1.997 0 013 12V7a4 4 0 014-4z" />
                  </svg>
                </div>
              </div>
            </div>

            {/* Error Message */}
            {error && (
              <div className="mb-8 p-4 bg-gradient-to-r from-red-50 to-red-50/50 border border-red-200/50 text-red-700 rounded-2xl font-medium">
                <div className="flex items-center gap-3">
                  <svg className="w-5 h-5 text-red-500 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                  </svg>
                  {error}
                </div>
              </div>
            )}

            {/* Join Button */}
            <button
              onClick={joinRoom}
              disabled={!isConnected || !roomId.trim()}
              className="w-full bg-[#14171F] hover:bg-[#14171F]/90 disabled:bg-slate-300 disabled:cursor-not-allowed text-white font-semibold py-5 px-6 rounded-2xl transition-all duration-300 flex items-center justify-center gap-3 shadow-lg shadow-[#14171F]/20 hover:shadow-xl hover:shadow-[#14171F]/30 hover:-translate-y-0.5 disabled:hover:translate-y-0 disabled:hover:shadow-lg group"
            >
              <svg className="w-5 h-5 group-hover:scale-110 transition-transform duration-200" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 10l4.553-2.276A1 1 0 0121 8.618v6.764a1 1 0 01-1.447.894L15 14M5 18h8a2 2 0 002-2V8a2 2 0 00-2-2H5a2 2 0 00-2 2v8a2 2 0 002 2z" />
              </svg>
              Join Room
            </button>

            {/* Footer */}
            <div className="mt-8 text-center">
              <p className="text-sm text-slate-500">
                Share the same room ID with friends to start chatting
              </p>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gradient-to-br from-slate-50 to-slate-100 p-6">
      <div className="max-w-7xl mx-auto">
        {/* Header */}
        <div className="flex flex-col lg:flex-row lg:justify-between lg:items-center mb-8 gap-4">
          <div>
            <div>
              <h1 className="text-2xl font-semibold text-slate-800">Room ID: {roomId}</h1>
              <p className="text-slate-500 mt-1">
                Total users in room: {remoteUsers.length + 1}
              </p>
            </div>
          </div>
          
          <div className="flex items-center gap-4">
            {/* Media Controls */}
            <div className="flex items-center gap-3">
              {/* Video Control */}
              <button
                onClick={toggleVideo}
                title={isVideoEnabled ? 'Turn off camera' : 'Turn on camera'}
                className={`w-14 h-14 rounded-full font-semibold transition-all duration-300 flex items-center justify-center shadow-lg hover:shadow-xl hover:-translate-y-1 group ${
                  isVideoEnabled 
                    ? 'bg-gradient-to-r from-[#C7F4C2] to-[#C7F4C2]/80 text-[#14171F] shadow-[#C7F4C2]/30 hover:shadow-[#C7F4C2]/40' 
                    : 'bg-gradient-to-r from-[#14171F] to-[#14171F]/90 text-white shadow-[#14171F]/30 hover:shadow-[#14171F]/40'
                }`}
              >
                {isVideoEnabled ? (
                  <svg className="w-6 h-6 group-hover:scale-110 transition-transform duration-200" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 10l4.553-2.276A1 1 0 0121 8.618v6.764a1 1 0 01-1.447.894L15 14M5 18h8a2 2 0 002-2V8a2 2 0 00-2-2H5a2 2 0 00-2 2v8a2 2 0 002 2z" />
                  </svg>
                ) : (
                  <svg className="w-6 h-6 group-hover:scale-110 transition-transform duration-200" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M16 10l4.553-2.276A1 1 0 0122 8.618v6.764a1 1 0 01-1.447.894L16 14m-2-4a2 2 0 00-2-2H6a2 2 0 00-2 2v4a2 2 0 002 2h6a2 2 0 002-2V10z" />
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4l16 16" />
                  </svg>
                )}
              </button>
              
              {/* Audio Control */}
              <button
                onClick={toggleAudio}
                title={isAudioEnabled ? 'Mute microphone' : 'Unmute microphone'}
                className={`w-14 h-14 rounded-full font-semibold transition-all duration-300 flex items-center justify-center shadow-lg hover:shadow-xl hover:-translate-y-1 group ${
                  isAudioEnabled 
                    ? 'bg-gradient-to-r from-[#BFB5FF] to-[#BFB5FF]/80 text-[#14171F] shadow-[#BFB5FF]/30 hover:shadow-[#BFB5FF]/40' 
                    : 'bg-gradient-to-r from-[#14171F] to-[#14171F]/90 text-white shadow-[#14171F]/30 hover:shadow-[#14171F]/40'
                }`}
              >
                {isAudioEnabled ? (
                  <svg className="w-6 h-6 group-hover:scale-110 transition-transform duration-200" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 11a7 7 0 01-7 7m0 0a7 7 0 01-7-7m7 7v4m0 0H8m4 0h4m-4-8a3 3 0 01-3-3V5a3 3 0 116 0v6a3 3 0 01-3 3z" />
                  </svg>
                ) : (
                  <svg className="w-6 h-6 group-hover:scale-110 transition-transform duration-200" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 9v3a3 3 0 11-6 0v-3m6 0V5a3 3 0 10-6 0v4m6 0h1a2 2 0 012 2v1a2 2 0 01-2 2h-1m-6-6H8a2 2 0 00-2 2v1a2 2 0 002 2h1m0 0v1a2 2 0 002 2h2a2 2 0 002-2v-1m-6 0h6" />
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 3l18 18" />
                  </svg>
                )}
              </button>
              
              {/* Chat Control */}
              <button
                onClick={toggleChat}
                title="Toggle chat"
                className={`relative w-14 h-14 rounded-full font-semibold transition-all duration-300 flex items-center justify-center shadow-lg hover:shadow-xl hover:-translate-y-1 group ${
                  showChat 
                    ? 'bg-gradient-to-r from-[#FFC76D] to-[#FFC76D]/80 text-[#14171F] shadow-[#FFC76D]/30 hover:shadow-[#FFC76D]/40' 
                    : 'bg-gradient-to-r from-[#14171F] to-[#14171F]/90 text-white shadow-[#14171F]/30 hover:shadow-[#14171F]/40'
                }`}
              >
                <svg className="w-6 h-6 group-hover:scale-110 transition-transform duration-200" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z" />
                </svg>
                {unreadCount > 0 && (
                  <div className="absolute -top-1 -right-1 w-6 h-6 bg-red-500 text-white text-xs font-bold rounded-full flex items-center justify-center shadow-lg">
                    {unreadCount > 99 ? '99+' : unreadCount}
                  </div>
                )}
              </button>
            </div>

            <button
              onClick={leaveRoom}
              title="Leave room"
              aria-label="Leave room"
              className="w-14 h-14 rounded-full bg-gradient-to-r from-red-500 to-red-600 hover:from-red-600 hover:to-red-700 text-white transition-all duration-300 flex items-center justify-center shadow-lg shadow-red-500/20 hover:shadow-xl hover:shadow-red-500/30 hover:-translate-y-1 group"
            >
              <svg className="w-6 h-6 group-hover:scale-110 transition-transform duration-200" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1" />
              </svg>
            </button>
          </div>
        </div>

        {/* Video Grid */}
        <div className="mb-8">
          {/* 0 remote: Local full width */}
          {remoteUsers.length === 0 ? (
            <div className="group">
              <div className="relative bg-gradient-to-br from-white/40 to-white/20 backdrop-blur-xl border border-white/20 rounded-3xl overflow-hidden aspect-video shadow-xl shadow-slate-200/50 group-hover:shadow-2xl group-hover:shadow-slate-200/60 transition-all duration-500">
                <MemoVideo innerRef={setLocalVideoEl} muted className="w-full h-full object-cover transform scale-x-[-1]" />
                <div className="absolute top-3 left-3">
                  <div className="bg-[#14171F] text-white/95 px-3 py-1 rounded-lg text-xs font-semibold shadow-md">You</div>
                </div>
                {!isVideoEnabled && (
                  <div className="absolute inset-0 bg-gradient-to-br from-slate-100/90 to-slate-50/90 backdrop-blur-sm flex items-center justify-center">
                    <div className="text-slate-600 text-center">
                      <div className="w-16 h-16 bg-white/80 rounded-2xl flex items-center justify-center mx-auto mb-4 shadow-lg">
                        <svg className="w-8 h-8" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M18.364 18.364A9 9 0 005.636 5.636m12.728 12.728L5.636 5.636" />
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M15 10l4.553-2.276A1 1 0 0121 8.618v6.764a1 1 0 01-1.447.894L15 14M5 18h8a2 2 0 002-2V8a2 2 0 00-2-2H5a2 2 0 00-2 2v8a2 2 0 002 2z" />
                        </svg>
                      </div>
                      <p className="font-semibold text-lg">Camera disabled</p>
                      <p className="text-sm text-slate-500 mt-1">Click to enable your camera</p>
                    </div>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              {/* Local */}
              <div className="group">
                <div className="relative bg-gradient-to-br from-white/40 to-white/20 backdrop-blur-xl border border-white/20 rounded-3xl overflow-hidden aspect-video shadow-xl shadow-slate-200/50 group-hover:shadow-2xl group-hover:shadow-slate-200/60 transition-all duration-500">
                  <MemoVideo innerRef={setLocalVideoEl} muted className="w-full h-full object-cover transform scale-x-[-1]" />
                  <div className="absolute top-3 left-3">
                    <div className="bg-[#14171F] text-white/95 px-3 py-1 rounded-lg text-xs font-semibold shadow-md">You</div>
                  </div>
                  {!isVideoEnabled && (
                    <div className="absolute inset-0 bg-gradient-to-br from-slate-100/90 to-slate-50/90 backdrop-blur-sm flex items-center justify-center">
                      <div className="text-slate-600 text-center">
                        <div className="w-16 h-16 bg-white/80 rounded-2xl flex items-center justify-center mx-auto mb-4 shadow-lg">
                          <svg className="w-8 h-8" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M18.364 18.364A9 9 0 005.636 5.636m12.728 12.728L5.636 5.636" />
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M15 10l4.553-2.276A1 1 0 0121 8.618v6.764a1 1 0 01-1.447.894L15 14M5 18h8a2 2 0 002-2V8a2 2 0 00-2-2H5a2 2 0 00-2 2v8a2 2 0 002 2z" />
                          </svg>
                        </div>
                        <p className="font-semibold text-lg">Camera disabled</p>
                        <p className="text-sm text-slate-500 mt-1">Click to enable your camera</p>
                      </div>
                    </div>
                  )}
                </div>
              </div>
              {/* Remotes */}
              {remoteUsers.map((userId, index) => {
                const media = remoteMediaState[userId];
                const camOff = media?.videoEnabled === false;
                return (
                  <div key={userId} className="group">
                    <div className="relative bg-gradient-to-br from-white/40 to-white/20 backdrop-blur-xl border border-white/20 rounded-3xl overflow-hidden aspect-video shadow-xl shadow-slate-200/50 group-hover:shadow-2xl group-hover:shadow-slate-200/60 transition-all duration-500">
                      <MemoVideo innerRef={setRemoteVideoRef(userId)} className="w-full h-full object-cover transform scale-x-[-1]" />
                      <div className="absolute top-3 left-3">
                        <div className="bg-[#14171F] text-white/95 px-3 py-1 rounded-lg text-xs font-semibold shadow-md">User {index + 1}</div>
                      </div>
                      {camOff && (
                        <div className="absolute inset-0 bg-gradient-to-br from-slate-100/90 to-slate-50/90 backdrop-blur-sm flex items-center justify-center">
                          <div className="text-slate-600 text-center">
                            <div className="w-12 h-12 bg-white/80 rounded-xl flex items-center justify-center mx-auto mb-3 shadow-md">
                              <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M18.364 18.364A9 9 0 005.636 5.636m12.728 12.728L5.636 5.636" />
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M15 10l4.553-2.276A1 1 0 0121 8.618v6.764a1 1 0 01-1.447.894L15 14M5 18h8a2 2 0 002-2V8a2 2 0 00-2-2H5a2 2 0 00-2 2v8a2 2 0 002 2z" />
                              </svg>
                            </div>
                            <p className="font-medium text-sm">Camera off</p>
                          </div>
                        </div>
                      )}
                      <div className="absolute top-3 right-3 flex gap-2">
                        <div className={`w-8 h-8 rounded-xl flex items-center justify-center shadow-lg ${media?.videoEnabled !== false ? 'bg-[#14171F] text-white' : 'bg-red-500 text-white'}`}>
                          {media?.videoEnabled !== false ? (
                            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 10l4.553-2.276A1 1 0 0121 8.618v6.764a1 1 0 01-1.447.894L15 14M5 18h8a2 2 0 002-2V8a2 2 0 00-2-2H5a2 2 0 00-2 2v8a2 2 0 002 2z" />
                            </svg>
                          ) : (
                            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M16 10l4.553-2.276A1 1 0 0122 8.618v6.764a1 1 0 01-1.447.894L16 14m-2-4a2 2 0 00-2-2H6a2 2 0 00-2 2v4a2 2 0 002 2h6a2 2 0 002-2V10z" />
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4l16 16" />
                            </svg>
                          )}
                        </div>
                        <div className={`w-8 h-8 rounded-xl flex items-center justify-center shadow-lg ${media?.audioEnabled !== false ? 'bg-[#14171F] text-white' : 'bg-red-500 text-white'}`}>
                          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            {media?.audioEnabled !== false ? (
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 11a7 7 0 01-7 7m0 0a7 7 0 01-7-7m7 7v4m0 0H8m4 0h4m-4-8a3 3 0 01-3-3V5a3 3 0 116 0v6a3 3 0 01-3 3z" />
                            ) : (
                              <>
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 9v3a3 3 0 11-6 0v-3m6 0V5a3 3 0 10-6 0v4m6 0h1a2 2 0 012 2v1a2 2 0 01-2 2h-1m-6-6H8a2 2 0 00-2 2v1a2 2 0 002 2h1m0 0v1a2 2 0 002 2h2a2 2 0 002-2v-1m-6 0h6" />
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 3l18 18" />
                              </>
                            )}
                          </svg>
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Chat Panel */}
        {showChat && (
          <div className="mb-8">
            <div className="bg-white/70 backdrop-blur-xl border border-white/20 rounded-3xl shadow-xl shadow-slate-200/50 overflow-hidden">
              {/* Chat Header */}
              <div className="bg-gradient-to-r from-[#14171F] to-[#14171F]/90 text-white p-4 flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z" />
                  </svg>
                  <h3 className="font-semibold">Room Chat</h3>
                </div>
                <button
                  onClick={toggleChat}
                  className="w-8 h-8 rounded-lg hover:bg-white/10 transition-colors duration-200 flex items-center justify-center"
                >
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              </div>

              {/* Messages */}
              <div 
                ref={chatMessagesRef}
                className="h-80 overflow-y-auto p-4 space-y-3"
              >
                {messages.length === 0 ? (
                  <div className="text-center text-slate-500 py-8">
                    <svg className="w-12 h-12 mx-auto mb-4 opacity-50" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z" />
                    </svg>
                    <p className="text-sm">No messages yet</p>
                    <p className="text-xs mt-1">Start the conversation!</p>
                  </div>
                ) : (
                  messages.map((message) => (
                    <div
                      key={message.id}
                      className={`flex ${message.sender === socketRef.current?.id ? 'justify-end' : 'justify-start'}`}
                    >
                      <div
                        className={`max-w-xs lg:max-w-md px-4 py-3 rounded-2xl shadow-sm ${
                          message.sender === socketRef.current?.id
                            ? 'bg-gradient-to-r from-[#14171F] to-[#14171F]/90 text-white'
                            : 'bg-white/80 text-slate-700 border border-slate-200/50'
                        }`}
                      >
                        {message.sender !== socketRef.current?.id && (
                          <div className="text-xs font-semibold mb-1 opacity-70">
                            {message.sender}
                          </div>
                        )}
                        <div className="text-sm leading-relaxed break-words">
                          {message.text}
                        </div>
                        <div className="text-xs mt-2 opacity-60">
                          {formatMessageTime(message.ts)}
                        </div>
                      </div>
                    </div>
                  ))
                )}

                {/* Typing Indicators */}
                <TypingIndicators typingUsers={typingUsers} />
              </div>

              {/* Message Input */}
              <div className="p-4 border-t border-slate-200/50">
                <div className="flex items-center gap-3">
                  <input
                    type="text"
                    value={newMessage}
                    onChange={(e) => handleTyping(e.target.value)}
                    onKeyPress={(e) => e.key === 'Enter' && sendMessage()}
                    placeholder="Type a message..."
                    className="flex-1 px-4 py-3 bg-white/50 border border-slate-200/50 rounded-2xl focus:outline-none focus:ring-2 focus:ring-[#14171F]/20 focus:border-[#14171F]/30 focus:bg-white/80 text-slate-700 placeholder-slate-400"
                    maxLength={2000}
                  />
                  <button
                    onClick={sendMessage}
                    disabled={!newMessage.trim()}
                    className="w-12 h-12 rounded-2xl bg-gradient-to-r from-[#14171F] to-[#14171F]/90 hover:from-[#14171F]/90 hover:to-[#14171F]/80 disabled:from-slate-300 disabled:to-slate-400 disabled:cursor-not-allowed text-white transition-all duration-300 flex items-center justify-center shadow-lg hover:shadow-xl hover:-translate-y-0.5 disabled:hover:translate-y-0 disabled:hover:shadow-lg group"
                  >
                    <svg className="w-5 h-5 group-hover:scale-110 transition-transform duration-200" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 19l9 2-9-18-9 18 9-2zm0 0v-8" />
                    </svg>
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

      </div>
    </div>
  );
};

export default VideoChat;
