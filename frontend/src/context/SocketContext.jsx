import { createContext, useContext, useEffect, useState } from 'react';
import { useAuth } from './AuthContext';
import { getWebSocketUrl } from '../utils/backendUrl';

const SocketContext = createContext(null);

export const useSocket = () => {
  const context = useContext(SocketContext);
  if (!context) {
    throw new Error('useSocket must be used within SocketProvider');
  }
  return context;
};

export const SocketProvider = ({ children }) => {
  const [socket, setSocket] = useState(null);
  const [connected, setConnected] = useState(false);
  const auth = useAuth();

  const user = auth?.user;
  // Reconnect only when the signed-in identity actually changes. Depending on
  // the `user` object reference tore the socket down on every /auth/me refresh.
  const userKey = user
    ? `${user.user_id ?? user.id ?? user.username ?? ''}|${user.role ?? ''}`
    : '';

  useEffect(() => {
    if (!userKey) {
      setSocket((current) => {
        current?.close();
        return null;
      });
      setConnected(false);
      return undefined;
    }

    const wsUrl = getWebSocketUrl();
    if (!wsUrl) {
      return undefined;
    }

    let cancelled = false;
    let newSocket;

    (async () => {
      const { io } = await import('socket.io-client');
      if (cancelled) return;

      let token = null;
      try { token = localStorage.getItem('token'); } catch (_) { /* storage blocked */ }
      newSocket = io(wsUrl, {
        // Polling first — more reliable on Railway / proxies; upgrades to websocket when available
        transports: ['polling', 'websocket'],
        reconnection: true,
        reconnectionDelay: 1000,
        reconnectionDelayMax: 10000,
        reconnectionAttempts: Infinity,
        withCredentials: true,
        ...(token ? { auth: { token } } : {}),
      });

      newSocket.on('connect', () => {
        if (!cancelled) setConnected(true);
      });

      newSocket.on('disconnect', () => {
        if (!cancelled) setConnected(false);
      });

      newSocket.on('connect_error', (error) => {
        if (import.meta.env.DEV) {
          console.warn('Socket connection error:', error?.message || error);
        }
        if (!cancelled) setConnected(false);
        if (
          error?.message?.toLowerCase?.().includes('unauthorized') ||
          error?.message?.toLowerCase?.().includes('auth')
        ) {
          newSocket.io.opts.reconnection = false;
          newSocket.close();
        }
      });

      if (!cancelled) setSocket(newSocket);
    })();

    return () => {
      cancelled = true;
      newSocket?.close();
    };
  }, [userKey]);

  const value = {
    socket,
    connected,
  };

  return <SocketContext.Provider value={value}>{children}</SocketContext.Provider>;
};
