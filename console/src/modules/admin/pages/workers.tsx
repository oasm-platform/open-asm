import ListWorkers from '@/pages/workers/list-workers';

/** Global (cloud) workers, which run the jobs of every workspace. */
export default function Workers() {
  return <ListWorkers scope="cloud" />;
}
