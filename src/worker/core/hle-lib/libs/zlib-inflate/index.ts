import { libRegistry } from '../../lib-registry';
import { zlibInflateDescriptor } from './descriptor';

libRegistry.register(() => zlibInflateDescriptor);
