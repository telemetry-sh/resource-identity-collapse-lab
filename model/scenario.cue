package lab

import "list"

// Every result in the lab is derived by this CUE model. The Node process only
// validates inputs, invokes `cue export`, and adapts the result to HTTP/OTLP.
serviceCount:       int & >=2 & <=12      @tag(serviceCount,type=int)
requestsPerService: int & >=100 & <=50000 @tag(requestsPerService,type=int)
hotErrorPercent:    int & >=1 & <=100     @tag(hotErrorPercent,type=int)
baselinePercent:    int & >=0 & <=50      @tag(baselinePercent,type=int)
alertThreshold:     int & >=1 & <=100     @tag(alertThreshold,type=int)

// Defaults are deliberately reintroduced at the consumption boundary. CUE
// does not propagate a referenced field's default through every expression,
// while an injected tag still overrides the matching default here.
_serviceCount:       serviceCount & (*8 | int)
_requestsPerService: requestsPerService & (*5000 | int)
_hotErrorPercent:    hotErrorPercent & (*40 | int)
_baselinePercent:    baselinePercent & (*1 | int)
_alertThreshold:     alertThreshold & (*10 | int)
_baselinePercent:    <_hotErrorPercent

#ServiceNames: [
	"checkout-api",
	"catalog-api",
	"inventory-api",
	"pricing-api",
	"recommendation-api",
	"payments-api",
	"fulfillment-api",
	"returns-api",
	"search-api",
	"accounts-api",
	"loyalty-api",
	"notifications-api",
]

_hotIndex: _serviceCount - 1

_services: [
	for i in list.Range(0, _serviceCount, 1) {
		index:        i
		name:         #ServiceNames[i]
		requestCount: _requestsPerService

		if i == _hotIndex {
			errorPercent: _hotErrorPercent
			errorCount:   _requestsPerService * _hotErrorPercent / 100
			isHot:        true
		}
		if i != _hotIndex {
			errorPercent: _baselinePercent
			errorCount:   _requestsPerService * _baselinePercent / 100
			isHot:        false
		}
		resourceBefore: {
			"service.namespace": "shop"
			"service.name":      #ServiceNames[i]
		}
		resourceAfterBlindUpsert: {
			"service.namespace": "shop"
			"service.name":      "commerce"
		}
		resourceAfterPreserve: {
			"service.namespace":   "shop"
			"service.name":        "commerce"
			"source.service.name": #ServiceNames[i]
		}
		resourceAfterSafeInsert: {
			"service.namespace": "shop"
			"service.name":      #ServiceNames[i]
		}
	},
]

_totalRequests: _serviceCount * _requestsPerService
_totalErrors: list.Sum([for service in _services {service.errorCount}])
_collapsedErrorPercent: _totalErrors * 100 / _totalRequests
_identityCollisions:    _serviceCount - 1
_identityLossPercent:   _identityCollisions * 100 / _serviceCount
_trueAlertFires:        _hotErrorPercent >= _alertThreshold
_blindAlertFires:       _collapsedErrorPercent >= _alertThreshold
_alertHidden:           _trueAlertFires && !_blindAlertFires

#Strategy: {
	id:                      string
	label:                   string
	action:                  string
	visibleServiceCount:     int
	recoverableServiceCount: int
	identityCollisions:      int
	observedMaxErrorPercent: number
	alertFires:              bool
	canFindHotService:       bool
	resourceKey:             string
	verdict:                 string
}

_strategies: [...#Strategy] & [
	{
		id:                      "source"
		label:                   "Source truth"
		action:                  "No Collector mutation"
		visibleServiceCount:     _serviceCount
		recoverableServiceCount: _serviceCount
		identityCollisions:      0
		observedMaxErrorPercent: _hotErrorPercent
		alertFires:              _trueAlertFires
		canFindHotService:       true
		resourceKey:             "service.name"
		verdict:                 "The hot service remains visible and the SLO alert fires."
	},
	{
		id:                      "blind-upsert"
		label:                   "Blind upsert"
		action:                  "UPSERT service.name = commerce"
		visibleServiceCount:     1
		recoverableServiceCount: 1
		identityCollisions:      _identityCollisions
		observedMaxErrorPercent: _collapsedErrorPercent
		alertFires:              _blindAlertFires
		canFindHotService:       false
		resourceKey:             "service.name"
		verdict:                 "Distinct services collapse into one aggregate; the hot service cannot be isolated."
	},
	{
		id:                      "preserve-then-upsert"
		label:                   "Preserve, then upsert"
		action:                  "INSERT source.service.name, then UPSERT service.name"
		visibleServiceCount:     1
		recoverableServiceCount: _serviceCount
		identityCollisions:      _identityCollisions
		observedMaxErrorPercent: _hotErrorPercent
		alertFires:              _trueAlertFires
		canFindHotService:       true
		resourceKey:             "source.service.name"
		verdict:                 "The normalized key collapses, but the preserved source key reconstructs the true SLO."
	},
	{
		id:                      "safe-insert"
		label:                   "Insert if missing"
		action:                  "INSERT service.name = commerce"
		visibleServiceCount:     _serviceCount
		recoverableServiceCount: _serviceCount
		identityCollisions:      0
		observedMaxErrorPercent: _hotErrorPercent
		alertFires:              _trueAlertFires
		canFindHotService:       true
		resourceKey:             "service.name"
		verdict:                 "Existing service identity wins; only missing service.name values would be backfilled."
	},
]

output: {
	meta: {
		lab:         "resource-identity-collapse-lab"
		model:       "CUE"
		schema:      "telemetry.sh/lab/v1"
		description: "A destructive resource upsert merges unrelated service populations and can hide an SLO breach."
	}
	inputs: {
		serviceCount:       _serviceCount
		requestsPerService: _requestsPerService
		hotErrorPercent:    _hotErrorPercent
		baselinePercent:    _baselinePercent
		alertThreshold:     _alertThreshold
	}
	summary: {
		totalRequests:         _totalRequests
		totalErrors:           _totalErrors
		trueMaxErrorPercent:   _hotErrorPercent
		collapsedErrorPercent: _collapsedErrorPercent
		identityCollisions:    _identityCollisions
		identityLossPercent:   _identityLossPercent
		trueAlertFires:        _trueAlertFires
		blindAlertFires:       _blindAlertFires
		alertHidden:           _alertHidden
		hotService:            _services[_hotIndex].name
	}
	strategies: _strategies
	services:   _services
	collectorConfigs: {
		blind: """
			processors:
			  resource/blind:
			    attributes:
			      - key: service.name
			        value: commerce
			        action: upsert
			"""
		preserve: """
			processors:
			  resource/preserve:
			    attributes:
			      - key: source.service.name
			        from_attribute: service.name
			        action: insert
			      - key: service.name
			        value: commerce
			        action: upsert
			"""
		safe: """
			processors:
			  resource/safe:
			    attributes:
			      - key: service.name
			        value: commerce
			        action: insert
			"""
	}
	finding: "\(_serviceCount) logical services become one indexed service after a blind upsert. The true \(_hotErrorPercent)% maximum is reported as \(_collapsedErrorPercent)%, so an alert at \(_alertThreshold)% is hidden: \(_alertHidden)."
}
