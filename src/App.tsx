import React from "react";
import { Route, Routes } from "react-router";
import Index from "pages/index";
import View from "pages/view";
import Iss from "pages/view/iss";
import Nbl from "pages/view/nbl";
import TestEvents from "pages/view/test-events";
import Admin from "pages/admin";
import AdminGps from "pages/admin/gps";
import AdminMediaOverrides from "pages/admin/mediaOverrides";
import AdminAncillaryData from "pages/admin/ancillaryData";
import AdminVideo from "pages/admin/videoStartTimeOverrides";
import AdminPhoto from "pages/admin/photoTimeShifts";
import AdminAssetOverrides from "pages/admin/assetOverrides";
import AdminPcdAudio from "pages/admin/pcdAudio";
import { EditPcdAudioRecord } from "pages/admin/pcdAudioUpsert";
import AdminAccessGrants from "pages/admin/accessGrants";
import { EditGPSRecord } from "pages/admin/gpsUpsert";
import { EditMediaOverridesRecord } from "pages/admin/mediaOverridesUpsert";
import { EditAncillaryDataRecord } from "pages/admin/ancillaryDataUpsert";
import { EditVideoRecord } from "pages/admin/videoStartTimeOverrideUpsert";
import { EditPhotoRecord } from "pages/admin/photoTimeShiftUpsert";
import { EditAssetOverrideRecord } from "pages/admin/assetOverrideUpsert";
import { EditAccessGrantRecord } from "pages/admin/accessGrantUpsert";
import RestrictedVideoAccess from "pages/admin/restrictedVideoAccess";
import { EnsureLogin } from "./packages/EnsureLogin";
import { Tooltip } from "react-tooltip";
import HLSPage from "pages/hls";
import ServerSocketStatus from "pages/admin/socketStatus";
import FetchInspector from "pages/admin/fetchInspector";
import AdminEphemeris from "pages/admin/ephemeris";
import AdminCacheManager from "pages/admin/cacheManager";

const App = (): React.ReactElement => {
  return (
    <>
      <EnsureLogin />
      <Routes>
        <Route path="/" element={<Index />} />
        <Route path="/view" element={<View />} />
        <Route path="/view/iss" element={<Iss />} />
        <Route path="/view/nbl" element={<Nbl />} />
        <Route path="/view/test-events" element={<TestEvents />} />
        <Route path="/admin" element={<Admin />} />
        <Route path="/admin/gps" element={<AdminGps />} />
        <Route path="/admin/mediaOverrides" element={<AdminMediaOverrides />} />
        <Route path="/admin/ancillaryData" element={<AdminAncillaryData />} />
        <Route path="/admin/videoStartTimeOverrides" element={<AdminVideo />} />
        <Route path="/admin/photoTimeShifts" element={<AdminPhoto />} />
        <Route path="/admin/assetOverrides" element={<AdminAssetOverrides />} />
        <Route path="/admin/accessGrants" element={<AdminAccessGrants />} />
        <Route path="/admin/gpsUpsert" element={<EditGPSRecord />} />
        <Route path="/admin/mediaOverridesUpsert" element={<EditMediaOverridesRecord />} />
        <Route path="/admin/ancillaryDataUpsert" element={<EditAncillaryDataRecord />} />
        <Route path="/admin/videoStartTimeOverrideUpsert" element={<EditVideoRecord />} />
        <Route path="/admin/photoTimeShiftUpsert" element={<EditPhotoRecord />} />
        <Route path="/admin/assetOverrideUpsert" element={<EditAssetOverrideRecord />} />
        <Route path="/admin/pcdAudio" element={<AdminPcdAudio />} />
        <Route path="/admin/pcdAudioUpsert" element={<EditPcdAudioRecord />} />
        <Route path="/admin/accessGrantUpsert" element={<EditAccessGrantRecord />} />
        <Route path="/admin/restrictedVideoAccess" element={<RestrictedVideoAccess />} />
        <Route path="/admin/ephemeris" element={<AdminEphemeris />} />
        <Route path="/admin/cacheManager" element={<AdminCacheManager />} />
        <Route path="/hls" element={<HLSPage />} />
        <Route path="/admin/socketStatus" element={<ServerSocketStatus />} />
        <Route path="/admin/fetchInspector" element={<FetchInspector />} />
      </Routes>
      <Tooltip
        id="app-tooltip"
        place="bottom"
        style={{
          backgroundColor: "gray",
          color: "white",
          fontSize: "smaller",
          opacity: 1,
        }}
      />
    </>
  );
};

export default App;
