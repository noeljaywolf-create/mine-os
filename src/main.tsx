import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import '@xyflow/react/dist/style.css';
import './index.css';

import { AppShell } from './app/AppShell';
import { CapabilityProvider } from './design-system';
import { useCapabilities, useSimulationDriver } from './store/hooks';
import type { Capability } from './domain/types';
import { LandingPage } from './website/LandingPage';

import { MissionControl } from './modules/MissionControl';
import { DigitalTwin } from './modules/DigitalTwin';
import { Dewatering } from './modules/Dewatering';
import { MineImpact } from './modules/MineImpact';
import { Incidents } from './modules/Incidents';
import { Alerts } from './modules/Alerts';
import { Energy } from './modules/Energy';
import { Production } from './modules/Production';
import { Scenarios } from './modules/Scenarios';
import { Forecast } from './modules/Forecast';
import { Assets } from './modules/Assets';
import { Telemetry } from './modules/Telemetry';
import { Decisions } from './modules/Decisions';
import { Investigations } from './modules/Investigations';
import { Analytics } from './modules/Analytics';
import { Governance } from './modules/Governance';
import { EngineeringLab } from './modules/EngineeringLab';
import { EngineeringConfig } from './modules/EngineeringConfig';
import { EngineeringErrorBoundary } from './components/EngineeringErrorBoundary';

function Root() {
  const capabilities = useCapabilities();
  useSimulationDriver();

  return (
    <CapabilityProvider can={(capability) => capabilities.can(capability as Capability)}>
      <Routes>
        <Route path="/" element={<LandingPage />} />
        <Route path="/app" element={<AppShell />}>
          <Route index element={<MissionControl />} />
          <Route path="digital-twin" element={<DigitalTwin />} />
          <Route path="dewatering" element={<Dewatering />} />
          <Route path="impact" element={<MineImpact />} />
          <Route path="incidents" element={<Incidents />} />
          <Route path="alerts" element={<Alerts />} />
          <Route path="energy" element={<Energy />} />
          <Route path="production" element={<Production />} />
          <Route path="scenarios" element={<Scenarios />} />
          <Route path="forecast" element={<Forecast />} />
          <Route path="assets" element={<Assets />} />
          <Route path="telemetry" element={<Telemetry />} />
          <Route path="decisions" element={<Decisions />} />
          <Route path="investigations" element={<Investigations />} />
          <Route path="analytics" element={<Analytics />} />
          <Route path="governance" element={<Governance />} />
          <Route path="engineering" element={<EngineeringLab />} />
          <Route path="engineering-config" element={<EngineeringConfig />} />
          <Route path="*" element={<Navigate to="/app" replace />} />
        </Route>
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </CapabilityProvider>
  );
}

const configuredBase = import.meta.env.BASE_URL;
const basePath = configuredBase.startsWith('/') ? configuredBase.replace(/\/$/, '') : '';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <BrowserRouter basename={basePath || '/'}>
      <EngineeringErrorBoundary><Root /></EngineeringErrorBoundary>
    </BrowserRouter>
  </React.StrictMode>,
);
