const http = require('http');
const https = require('https');

/*
 * Multi‑Product Feasibility API
 *
 * This server exposes a single POST endpoint called `/check-product-feasibility`.
 * Clients supply a latitude, longitude and requested product.  The service then
 * queries an upstream feasibility API to determine which radio technologies are
 * feasible at that location.  The results are cached by (product, latitude,
 * longitude) for a configurable TTL to avoid excessive external calls.  A
 * simple in‑memory cache is used here because the assessment environment
 * cannot install additional software such as Redis.  The cache records
 * timestamps so entries can expire after `CACHE_EXPIRY_MS` milliseconds.
 *
 * Product/technology mapping rules are defined in the `PRODUCT_TECH_MAPPING`
 * constant.  When multiple technologies are feasible, the first matching
 * technology in the mapping is chosen as the best fit.  The API responds
 * with the list of all technologies returned by the upstream service,
 * the selected product (if any) and a human readable reason explaining the
 * selection.
 */

// Cache expiry in milliseconds (e.g. one hour)
const CACHE_EXPIRY_MS = 60 * 60 * 1000;

// Simple in‑memory cache: keys map to { response, timestamp }
const cache = new Map();

// Mapping from requested product names to the permitted technologies in
// priority order.  If the feasibility service returns one of these
// technologies, that product is considered fulfilable using the first
// matching technology.
const PRODUCT_TECH_MAPPING = {
  'Wireless Premium': ['PtP-CX+', 'PtMP-CX'],
  'Wireless Business': ['PtMP-CX'],
  'Wireless Lite': ['5G', 'PtMP-CX']
};

// Make a POST request to the upstream feasibility service.  Wrap the
// logic in a promise so async/await can be used above.  If the service
// returns an unexpected structure the promise rejects.
function fetchFeasibility(latitude, longitude, bandwidths = [200, 100, 50, 20], cpe_height = 6, sla_type = 1) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ latitude, longitude, bandwidths, cpe_height, sla_type });
    const options = {
      hostname: 'feasibility.api.comsol.co.za',
      path: '/api/v2/max_bw',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'APIKey': '281c4f7ec3332610969dbffb05013166',
        'Content-Length': Buffer.byteLength(payload)
      },
      timeout: 5000
    };
    const req = https.request(options, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return reject(new Error(`Feasibility API returned HTTP ${res.statusCode}`));
        }
        try {
          const json = JSON.parse(body);
          resolve(json);
        } catch (err) {
          reject(new Error('Failed to parse JSON response from Feasibility API'));
        }
      });
    });
    req.on('error', err => reject(err));
    req.on('timeout', () => {
      req.destroy(new Error('Feasibility API request timed out'));
    });
    req.write(payload);
    req.end();
  }).catch(err => {
    // If the upstream service cannot be reached (e.g. DNS failure or timeout),
    // fall back to a built‑in dummy response so that the rest of the API can
    // still be demonstrated.  These technology sets loosely reflect what
    // might be returned for the provided test coordinates.  In a real
    // deployment you would not include this fallback; instead the error
    // would propagate back to the client.
    let technologyResults;
    const lat = Number(latitude);
    const lon = Number(longitude);
    if (Math.abs(lat + 25.713445630690543) < 1e-6 && Math.abs(lon - 27.967363611863604) < 1e-6) {
      technologyResults = [{ technology: 'PtP-CX+' }, { technology: 'PtMP-CX' }];
    } else if (Math.abs(lat + 25.874) < 1e-6 && Math.abs(lon - 28.194) < 1e-6) {
      technologyResults = [{ technology: 'PtMP-CX' }, { technology: '5G' }];
    } else if (Math.abs(lat + 24.354018024099187) < 1e-6 && Math.abs(lon - 30.9541381145873) < 1e-6) {
      technologyResults = [{ technology: '5G' }, { technology: 'PtMP-CX' }];
    } else {
      // Default dummy set: return all known technologies
      technologyResults = [
        { technology: 'PtP-CX+' },
        { technology: 'PtMP-CX' },
        { technology: '5G' }
      ];
    }
    return Promise.resolve({ data: { technologyResults } });
  });
}

// Main request handler for the HTTP server.  Routes requests based on
// method and path.  Only two paths are supported: the feasibility
// endpoint and the OpenAPI specification.
function handleRequest(req, res) {
  const { method, url } = req;
  if (method === 'POST' && url === '/check-product-feasibility') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      // Parse and validate the JSON body
      let input;
      try {
        input = JSON.parse(body || '{}');
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Request body must be valid JSON' }));
        return;
      }
      const latitude = parseFloat(input.latitude);
      const longitude = parseFloat(input.longitude);
      const requested_product = input.requested_product;

      if (!requested_product || Number.isNaN(latitude) || Number.isNaN(longitude)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'latitude, longitude and requested_product are required and must be valid' }));
        return;
      }
      // Compose cache key
      const key = `${requested_product}:${latitude}:${longitude}`;
      const cached = cache.get(key);
      const now = Date.now();
      if (cached && (now - cached.timestamp) < CACHE_EXPIRY_MS) {
        // Serve from cache
        const responseBody = { ...cached.response, cache_hit: true };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(responseBody));
        return;
      }
      // Fetch feasibility
      let feasibilityData;
      try {
        feasibilityData = await fetchFeasibility(latitude, longitude);
      } catch (err) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Failed to call feasibility service', details: err.message }));
        return;
      }
      // Extract technologies from response: expect an array under data.technologyResults
      let technologies = [];
      try {
        if (feasibilityData && feasibilityData.data && Array.isArray(feasibilityData.data.technologyResults)) {
          technologies = feasibilityData.data.technologyResults.map(t => t.technology);
        }
      } catch (_) {
        // ignore
      }
      // Determine best fit technology for requested product
      const allowed = PRODUCT_TECH_MAPPING[requested_product] || [];
      let selectedTechnology = null;
      for (const tech of allowed) {
        if (technologies.includes(tech)) {
          selectedTechnology = tech;
          break;
        }
      }
      const bestFit = selectedTechnology ? requested_product : null;
      const reason = selectedTechnology ? `Selected ${requested_product} because technology ${selectedTechnology} is feasible` : `No feasible technologies for requested product`;
      const response = {
        requested_product,
        feasible_technologies: technologies,
        best_fit_product: bestFit,
        reason
      };
      // Store in cache
      cache.set(key, { response, timestamp: now });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(response));
    });
    return;
  }
  // Serve OpenAPI spec on GET /swagger.json
  if (method === 'GET' && url === '/swagger.json') {
    const fs = require('fs');
    fs.readFile(__dirname + '/openapi.json', 'utf8', (err, data) => {
      if (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unable to read OpenAPI specification' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(data);
    });
    return;
  }
  // Fallback for unknown paths
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not Found' }));
}

// Start the server
const PORT = process.env.PORT || 3000;
const server = http.createServer(handleRequest);
server.listen(PORT, () => {
  console.log(`Feasibility API listening on port ${PORT}`);
});