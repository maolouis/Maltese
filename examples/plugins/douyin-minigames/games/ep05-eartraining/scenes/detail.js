import { challenge } from '../art.js';
let instance; export function createScene(){ return instance || (instance=challenge(false)); }
