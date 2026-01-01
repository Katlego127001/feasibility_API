# Multi‑Product Feasibility API

This project contains a simple Node.js implementation of the multi‑product feasibility assessment described in the technical specification.  It exposes a RESTful API that accepts a product name and geographic coordinates, calls an upstream feasibility service to determine what technologies are viable, caches results to avoid repeated lookups, maps technologies back to the requested product and returns a structured response.

> **Note**: The assessment environment does not permit installation of external software such as Redis or NPM packages.  To satisfy the caching requirement under these constraints, the implementation uses a plain JavaScript `Map` as an in‑memory cache.  The cache key combines the requested product and location; entries expire automatically after one hour.  In a production environment this cache would be replaced with a proper Redis client and server.

## Running the service

1. Navigate into the project directory:

   ```sh
   cd feasibility-api
   ```

2. Start the server using Node:

   ```sh
   node server.js
   ```

   The server listens on port **3000** by default.  You can override this by setting the `PORT` environment variable, e.g. `PORT=8080 node server.js`.

3. Once running, you can exercise the API using `curl` or any HTTP client.  For example:

   ```sh
   curl -X POST http://localhost:3000/check-product-feasibility \
        -H "Content-Type: application/json" \
        -d '{"latitude":-25.874,"longitude":28.194,"requested_product":"Wireless Business"}'
   ```

   The response will resemble:

   ```json
   {
     "requested_product": "Wireless Business",
     "feasible_technologies": ["PtMP-CX", "5G"],
     "best_fit_product": "Wireless Business",
     "reason": "Selected Wireless Business because technology PtMP-CX is feasible"
   }
   ```

4. The OpenAPI/Swagger specification is served at `http://localhost:3000/swagger.json`.  You can import this specification into any tool that understands the OpenAPI 3.0 format (e.g. Postman, Swagger UI) to explore the API interactively.  Because external network access is restricted, the project does not embed Swagger UI itself; instead it publishes the JSON specification only.

## Caching behaviour

Results are cached by `(requested_product, latitude, longitude)` for one hour.  When a request is fulfilled from the cache the response includes a `cache_hit` property set to `true`.  Otherwise the server will make a new call to the upstream feasibility service and then populate the cache.

In a real deployment you would replace the in‑memory cache with a Redis client.  The key structure, TTL and logging strategy would remain similar.  For example, a key might look like `Wireless Business:-25.874:28.194` with an expiry time of one hour.

## Product mapping logic

The mapping between products and technologies is hard‑coded in `server.js` according to the specification:

* **Wireless Premium** → can be fulfilled by **PtP‑CX+** or **PtMP‑CX** (first match wins).
* **Wireless Business** → can be fulfilled by **PtMP‑CX**.
* **Wireless Lite** → can be fulfilled by **5G** or **PtMP‑CX**.

During a request, the server compares the list of technologies returned by the upstream service against the allowed technologies for the requested product.  The first match determines the best‑fit product; if none of the allowed technologies are present the `best_fit_product` field is `null` and the response explains that no technologies were feasible.