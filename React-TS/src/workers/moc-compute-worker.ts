// Helper thread for one MOC run. The simulation worker starts these through
// MOCSimulatorParallel; each one steps its share of the pipes every time step.
// Imports only the step code, not the whole engine, so it starts quickly.
import { serveMocWorker } from '@tsnet-ts/ts-net/simulation/moc-worker-core.ts';

serveMocWorker();
