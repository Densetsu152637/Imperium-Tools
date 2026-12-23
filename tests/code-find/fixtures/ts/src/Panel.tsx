import React from 'react';
import { Disk } from './store';
export const Panel = () => <div>{new Disk().save('x')}</div>;
