import React, { useState, useRef, useEffect } from 'react';
import {
  Server,
  Cpu,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  Loader2,
  ChevronDown,
  X,
} from 'lucide-react';
import { useServiceHealth, SERVICE_STATUS } from '../context/ServiceHealthContext';
import './ServiceStatusIndicator.css';

const STATUS_META = {
  [SERVICE_STATUS.CONNECTING]: {
    label: 'Connecting',
    tone: 'connecting',
    description: 'Establishing initial connection...',
  },
  [SERVICE_STATUS.WAKING]: {
    label: 'Waking Up',
    tone: 'waking',
    description: 'Render instance is starting from sleep (usually 20–50s)...',
  },
  [SERVICE_STATUS.CONNECTED]: {
    label: 'Connected',
    tone: 'connected',
    description: 'Service is live and ready.',
  },
  [SERVICE_STATUS.UNAVAILABLE]: {
    label: 'Unavailable',
    tone: 'unavailable',
    description: 'Could not reach service within timeout.',
  },
};

const ServiceRow = ({ icon: Icon, service, onRetry, extraInfo }) => {
  const meta = STATUS_META[service.status] || STATUS_META[SERVICE_STATUS.CONNECTING];
  const isBusy =
    service.status === SERVICE_STATUS.CONNECTING ||
    service.status === SERVICE_STATUS.WAKING;

  return (
    <div className={`service-status-row tone-${meta.tone}`}>
      <div className="service-row-top">
        <div className="service-row-identity">
          <span className={`service-row-icon tone-${meta.tone}`}>
            <Icon size={15} />
          </span>
          <div>
            <div className="service-row-name">{service.name}</div>
            <div className="service-row-sub">{extraInfo || meta.description}</div>
          </div>
        </div>

        <span className={`service-row-badge tone-${meta.tone}`}>
          {isBusy && <Loader2 size={11} className="service-spin" />}
          {service.status === SERVICE_STATUS.CONNECTED && <CheckCircle2 size={11} />}
          {service.status === SERVICE_STATUS.UNAVAILABLE && <AlertTriangle size={11} />}
          <span>{meta.label}</span>
        </span>
      </div>

      {service.status === SERVICE_STATUS.WAKING && service.attempts > 1 && (
        <div className="service-row-attempt">
          Auto-retry attempt #{service.attempts}... waiting for server startup
        </div>
      )}

      {service.status === SERVICE_STATUS.UNAVAILABLE && (
        <div className="service-row-error-wrap">
          <span className="service-row-error-text">
            {service.error || 'Service did not respond in time.'}
          </span>
          <button
            type="button"
            className="service-row-retry-btn"
            onClick={onRetry}
          >
            <RefreshCw size={12} />
            <span>Retry</span>
          </button>
        </div>
      )}
    </div>
  );
};

/**
 * Compact, non-intrusive Service Health & Wake-Up Status Pill + Popover
 * @param {{ variant?: 'header' | 'floating' }} props
 */
const ServiceStatusIndicator = ({ variant = 'header' }) => {
  const {
    backend,
    ai,
    isAllConnected,
    hasAnyUnavailable,
    isAnyWaking,
    retryBackend,
    retryAi,
    retryAll,
  } = useServiceHealth();

  const [open, setOpen] = useState(false);
  const containerRef = useRef(null);

  useEffect(() => {
    if (!open) return;
    const handleClickOutside = (e) => {
      if (containerRef.current && !containerRef.current.contains(e.target)) {
        setOpen(false);
      }
    };
    const handleEscape = (e) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [open]);

  const hasWakingService =
    backend.status === SERVICE_STATUS.WAKING ||
    ai.status === SERVICE_STATUS.WAKING;

  // Keep UI completely clean and identical to normal layout unless a service
  // is actively waking up from cold sleep (>2.5s) or unavailable after timeout.
  if (isAllConnected || (!hasWakingService && !hasAnyUnavailable)) {
    return null;
  }

  let pillTone = 'connecting';
  let pillText = 'Connecting...';
  let pillShortText = 'Connecting';

  if (hasAnyUnavailable && !isAnyWaking) {
    pillTone = 'unavailable';
    pillText =
      backend.status === SERVICE_STATUS.UNAVAILABLE && ai.status === SERVICE_STATUS.UNAVAILABLE
        ? 'Services Unavailable'
        : backend.status === SERVICE_STATUS.UNAVAILABLE
        ? 'Backend Unavailable'
        : 'AI Service Unavailable';
    pillShortText = 'Unavailable';
  } else if (hasWakingService) {
    pillTone = 'waking';
    if (backend.status === SERVICE_STATUS.WAKING && ai.status !== SERVICE_STATUS.WAKING) {
      pillText = 'Waking Backend...';
    } else if (ai.status === SERVICE_STATUS.WAKING && backend.status !== SERVICE_STATUS.WAKING) {
      pillText = 'Waking AI Engine...';
    } else {
      pillText = 'Waking Services...';
    }
    pillShortText = 'Waking...';
  }

  const backendMeta =
    backend.status === SERVICE_STATUS.CONNECTED
      ? `Connected (${backend.latencyMs}ms)${
          backend.details?.neon_database === 'CONNECTED' ? ' • Neon DB Live' : ''
        }`
      : null;

  const aiMeta =
    ai.status === SERVICE_STATUS.CONNECTED
      ? `Connected (${ai.latencyMs}ms)${
          ai.details?.gemini_model ? ` • ${ai.details.gemini_model}` : ''
        }`
      : null;

  return (
    <div
      ref={containerRef}
      className={`service-status-root variant-${variant}`}
    >
      <div className="service-status-pill-group">
        <button
          type="button"
          className={`service-status-pill tone-${pillTone}`}
          onClick={() => setOpen((prev) => !prev)}
          aria-expanded={open}
          aria-label={`Service connection status: ${pillText}`}
          title="Inspect Backend API & AI Reasoning Service connection status"
        >
          {pillTone === 'connected' && <span className="status-dot dot-connected" />}
          {pillTone === 'connecting' && <Loader2 size={13} className="service-spin" />}
          {pillTone === 'waking' && <Loader2 size={13} className="service-spin" />}
          {pillTone === 'unavailable' && <AlertTriangle size={13} />}

          <span className="status-pill-text-full">{pillText}</span>
          <span className="status-pill-text-short">{pillShortText}</span>
          <ChevronDown size={13} className={`status-chevron ${open ? 'is-open' : ''}`} />
        </button>

        {hasAnyUnavailable && !isAnyWaking && (
          <button
            type="button"
            className="service-quick-retry-btn"
            onClick={() => retryAll()}
            title="Retry unavailable services"
            aria-label="Retry unavailable services"
          >
            <RefreshCw size={12} />
            <span className="status-pill-text-full">Retry</span>
          </button>
        )}
      </div>

      {open && (
        <div className="service-status-popover" role="dialog" aria-label="Service Readiness">
          <div className="service-popover-header">
            <div>
              <h3 className="service-popover-title">Cloud Service Status</h3>
              <p className="service-popover-subtitle">
                Automatic Render wake-up & health telemetry
              </p>
            </div>
            <button
              type="button"
              className="service-popover-close"
              onClick={() => setOpen(false)}
              aria-label="Close service status details"
            >
              <X size={15} />
            </button>
          </div>

          <div className="service-popover-list">
            <ServiceRow
              icon={Server}
              service={backend}
              onRetry={retryBackend}
              extraInfo={backendMeta}
            />
            <ServiceRow
              icon={Cpu}
              service={ai}
              onRetry={retryAi}
              extraInfo={aiMeta}
            />
          </div>

          <div className="service-popover-footer">
            {hasAnyUnavailable ? (
              <button
                type="button"
                className="service-popover-retry-all"
                onClick={() => retryAll()}
              >
                <RefreshCw size={13} />
                <span>Retry Unavailable Services</span>
              </button>
            ) : isAllConnected ? (
              <span className="service-popover-note">
                All services verified online. No further polling active.
              </span>
            ) : (
              <span className="service-popover-note">
                UI remains interactive while sleeping services start automatically.
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

export default ServiceStatusIndicator;
