import {DeliveryProtocol,ExecutionCapacityWait} from '../../src/delivery-protocol.ts';
const [database,goalId,workspace]=process.argv.slice(2);
if(!database||!goalId||!workspace)throw Error('fixture arguments missing');
const protocol=new DeliveryProtocol(database);
try {protocol.startRun(goalId,'pi-runner',workspace);process.stdout.write('started');}
catch(error){if(error instanceof ExecutionCapacityWait)process.stdout.write('waiting');else throw error;}
finally{protocol.close();}

