const LIBRARY_WORKSPACE = "00000000-0000-0000-0000-000000000001";
const PILOT_WORKSPACE = "00000000-0000-0000-0000-000000000002";
const LIVE_PILOT_ID = /^pilot-[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}\.json$/i;
const liveGraphEnabled = (id) => process.env.GRAPH_LIVE_SYNC === "1" && LIVE_PILOT_ID.test(id);
module.exports = { LIBRARY_WORKSPACE, PILOT_WORKSPACE, liveGraphEnabled };
