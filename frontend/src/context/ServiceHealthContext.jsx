import React, { createContext, useContext, useEffect, useState, useCallback, useMemo } from 'react';
import {
  serviceHealthManager,
  SERVICE_STATUS,
  SERVICE_KEYS,
} from '../services/serviceHealthManager';

const ServiceHealthContext = createContext(null);

export const ServiceHealthProvider = ({ children }) => {
  const [snapshot, setSnapshot] = useState(() => serviceHealthManager.getSnapshot());

  useEffect(() => {
    const unsubscribe = serviceHealthManager.subscribe((nextSnapshot) => {
      setSnapshot(nextSnapshot);
    });

    // Initiate concurrent wake-up health checks as early as possible on app mount.
    // Singleton deduplication inside serviceHealthManager ensures no duplicate requests
    // occur under React StrictMode double-renders or route transitions.
    serviceHealthManager.startAll();

    return () => {
      unsubscribe();
    };
  }, []);

  const retryBackend = useCallback(() => {
    return serviceHealthManager.retryService(SERVICE_KEYS.BACKEND);
  }, []);

  const retryAi = useCallback(() => {
    return serviceHealthManager.retryService(SERVICE_KEYS.AI);
  }, []);

  const retryAll = useCallback(() => {
    return serviceHealthManager.retryAll();
  }, []);

  const waitForServices = useCallback((deps) => {
    return serviceHealthManager.waitForServices(deps);
  }, []);

  const value = useMemo(
    () => ({
      ...snapshot,
      retryBackend,
      retryAi,
      retryAll,
      waitForServices,
    }),
    [snapshot, retryBackend, retryAi, retryAll, waitForServices]
  );

  return (
    <ServiceHealthContext.Provider value={value}>
      {children}
    </ServiceHealthContext.Provider>
  );
};

export const useServiceHealth = () => {
  const ctx = useContext(ServiceHealthContext);
  if (!ctx) {
    throw new Error('useServiceHealth must be used inside a ServiceHealthProvider');
  }
  return ctx;
};

export { SERVICE_STATUS, SERVICE_KEYS };
