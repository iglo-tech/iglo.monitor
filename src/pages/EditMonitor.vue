<template>
    <transition name="slide-fade" appear>
        <div>
            <NotFoundState
                v-if="loadError"
                :title="pageName"
                :message="loadError"
                back-to="/dashboard"
                :back-label="$t('Dashboard')"
            />
            <LockedWhileLoading v-else :title="pageName" :loading="isLoading">
                <form @submit.prevent="submit">
                    <div class="shadow-box shadow-box-with-fixed-bottom-bar">
                        <div v-if="unreadableSettings.length > 0" class="alert alert-danger rounded-3" role="alert">
                            <p>{{ $t("unreadableSettings", [unreadableSettingNames]) }}</p>
                            <p>{{ $t("unreadableSettingsHint") }}</p>
                            <div class="d-flex flex-wrap gap-2">
                                <button
                                    v-for="name in unreadableSettings"
                                    :key="name"
                                    type="button"
                                    class="btn btn-normal"
                                    @click="useDefaultSetting(name)"
                                >
                                    {{ $t("useDefaultFor", [$t(labelOfSetting(name))]) }}
                                </button>
                            </div>
                        </div>
                        <div class="row">
                            <div class="col-md-6">
                                <h2 class="mb-2">{{ $t("General") }}</h2>

                                <!-- Always here, so that Vue does not move the type select, which would lose the focus -->
                                <div>
                                    <i18n-t
                                        v-if="monitor.type === 'globalping'"
                                        keypath="GlobalpingMonitorDescription"
                                        tag="p"
                                        class="form-text"
                                    >
                                        <template #accountSettings>
                                            <router-link to="/settings/general">
                                                {{ $t("account settings") }}
                                            </router-link>
                                        </template>
                                        <template #docs>
                                            <a
                                                href="https://github.com/jsdelivr/globalping?tab=readme-ov-file#uptime-monitoring-use-cases"
                                                target="_blank"
                                            >
                                                {{ $t("documentation") }}
                                            </a>
                                        </template>
                                    </i18n-t>
                                </div>

                                <div class="my-3">
                                    <label for="type" class="form-label">{{ $t("Monitor Type") }}</label>
                                    <select
                                        id="type"
                                        :value="monitor.type"
                                        class="form-select"
                                        data-testid="monitor-type-select"
                                        @change="changeType($event.target.value)"
                                    >
                                        <!-- Unsorted, since HTTP is commonly used -->
                                        <optgroup :label="$t('General Monitor Type')">
                                            <option value="http">HTTP(s)</option>
                                            <option value="keyword">HTTP(s) - {{ $t("Keyword") }}</option>
                                            <option value="port">TCP Port</option>
                                            <option value="ping">Ping</option>
                                            <option value="dns">DNS</option>
                                            <option value="docker">
                                                {{ $t("Docker Container") }}
                                            </option>
                                            <option
                                                v-if="
                                                    ['linux', 'win32'].includes($root.info.runtime.platform) &&
                                                    !$root.info.isContainer
                                                "
                                                value="system-service"
                                            >
                                                {{ $t("System Service") }}
                                            </option>
                                            <option value="real-browser">
                                                HTTP(s) - Browser Engine (Chrome/Chromium) (Beta)
                                            </option>
                                        </optgroup>

                                        <optgroup :label="$t('monitorTypeSpecial')">
                                            <option value="group">
                                                {{ $t("Group") }}
                                            </option>
                                        </optgroup>

                                        <optgroup :label="$t('Passive Monitor Type')">
                                            <option value="push">Push</option>
                                            <option value="manual">
                                                {{ $t("Manual") }}
                                            </option>
                                        </optgroup>

                                        <!-- Should sort from A to Z in this category -->
                                        <optgroup :label="$t('Specific Monitor Type')">
                                            <option value="globalping">
                                                {{ $t("Globalping - Access global monitoring probes") }}
                                            </option>
                                            <option value="grpc-keyword">gRPC(s) - {{ $t("Keyword") }}</option>
                                            <option value="json-query">HTTP(s) - {{ $t("Json Query") }}</option>
                                            <option value="kafka-producer">Kafka Producer</option>
                                            <option value="mqtt">MQTT</option>
                                            <option value="rabbitmq">RabbitMQ</option>
                                            <option v-if="!$root.info.isContainer" value="sip-options">
                                                SIP Options Ping
                                            </option>
                                            <option value="smtp">SMTP</option>
                                            <option value="snmp">SNMP</option>
                                            <option v-if="!$root.info.isContainer" value="tailscale-ping">
                                                Tailscale Ping
                                            </option>
                                            <option value="websocket-upgrade">Websocket Upgrade</option>
                                        </optgroup>

                                        <!-- Should sort from A to Z in this category -->
                                        <optgroup :label="$t('monitorTypeDatabase')">
                                            <option value="sqlserver">Microsoft SQL Server</option>
                                            <option value="mongodb">MongoDB</option>
                                            <option value="mysql">MySQL/MariaDB</option>
                                            <option value="oracledb">Oracle Database</option>
                                            <option value="postgres">PostgreSQL</option>
                                            <option value="radius">Radius</option>
                                            <option value="redis">Redis</option>
                                        </optgroup>

                                        <!-- Should sort from A to Z in this category -->
                                        <optgroup :label="$t('monitorTypeGameServer')">
                                            <option value="gamedig">GameDig</option>
                                            <option value="steam">
                                                {{ $t("Steam Game Server") }}
                                            </option>
                                        </optgroup>
                                    </select>
                                    <i18n-t
                                        v-if="monitor.type === 'rabbitmq'"
                                        keypath="rabbitmqHelpText"
                                        tag="div"
                                        class="form-text"
                                    >
                                        <template #rabitmq_documentation>
                                            <a
                                                href="https://www.rabbitmq.com/docs/manage-rabbitmq"
                                                target="_blank"
                                                rel="noopener noreferrer"
                                            >
                                                RabbitMQ documentation
                                            </a>
                                        </template>
                                    </i18n-t>
                                </div>

                                <div v-if="monitor.type === 'tailscale-ping'" class="alert alert-warning" role="alert">
                                    {{ $t("tailscalePingWarning") }}
                                </div>

                                <div v-if="monitor.type === 'globalping'" class="my-3">
                                    <label for="subtype" class="form-label">{{ $t("Monitor Subtype") }}</label>
                                    <select
                                        id="subtype"
                                        v-model="monitor.subtype"
                                        class="form-select"
                                        data-testid="monitor-subtype-select"
                                        @change="changeSubtype(monitor)"
                                    >
                                        <option value="ping">Ping</option>
                                        <option value="http">HTTP(s)</option>
                                        <option value="dns">DNS</option>
                                    </select>
                                </div>

                                <div v-if="monitor.type === 'sip-options'" class="alert alert-warning" role="alert">
                                    {{ $t("sipsakPingWarning") }}
                                </div>

                                <!-- Friendly Name -->
                                <div class="my-3">
                                    <label for="name" class="form-label">{{ $t("Friendly Name") }}</label>
                                    <input
                                        id="name"
                                        v-model="monitor.name"
                                        type="text"
                                        class="form-control"
                                        data-testid="friendly-name-input"
                                        :placeholder="defaultFriendlyName"
                                    />
                                </div>

                                <!-- Manual Status switcher -->
                                <div v-if="monitor.type === 'manual'" class="mb-3">
                                    <div class="btn-group w-100 mb-3">
                                        <button class="btn btn-success" @click="monitor.manual_status = 1">
                                            <app-icon icon="check" />
                                            {{ $t("Up") }}
                                        </button>
                                        <button class="btn btn-danger" @click="monitor.manual_status = 0">
                                            <app-icon icon="times" />
                                            {{ $t("Down") }}
                                        </button>
                                    </div>
                                </div>

                                <!-- URL -->
                                <div
                                    v-if="
                                        monitor.type === 'websocket-upgrade' ||
                                        monitor.type === 'http' ||
                                        monitor.type === 'keyword' ||
                                        monitor.type === 'json-query' ||
                                        monitor.type === 'real-browser'
                                    "
                                    class="my-3"
                                >
                                    <label for="url" class="form-label">{{ $t("URL") }}</label>
                                    <input
                                        id="url"
                                        v-model="monitor.url"
                                        type="url"
                                        class="form-control"
                                        :pattern="monitor.type !== 'websocket-upgrade' ? 'https?://.+' : 'wss?://.+'"
                                        required
                                        data-testid="url-input"
                                    />
                                </div>

                                <template v-if="monitor.type === 'websocket-upgrade'">
                                    <h2 class="mt-5 mb-2">{{ $t("WebSocket Options") }}</h2>

                                    <!-- Websocket Subprotocol Docs: https://www.iana.org/assignments/websocket/websocket.xml#subprotocol-name -->
                                    <div class="my-3">
                                        <label for="ws_subprotocol" class="form-label">
                                            {{ $t("Subprotocol(s)") }}
                                        </label>
                                        <input
                                            id="ws_subprotocol"
                                            v-model="monitor.wsSubprotocol"
                                            type="text"
                                            class="form-control"
                                            placeholder="mielecloudconnect,soap"
                                        />
                                        <i18n-t tag="div" class="form-text" keypath="wsSubprotocolDescription">
                                            <template #documentation>
                                                <a
                                                    href="https://www.iana.org/assignments/websocket/websocket.xml#subprotocol-name"
                                                    target="_blank"
                                                    rel="noopener noreferrer"
                                                >
                                                    {{ $t("documentationOf", ["IANA"]) }}
                                                </a>
                                            </template>
                                        </i18n-t>
                                    </div>

                                    <!-- Custom Headers -->
                                    <div class="my-3">
                                        <label for="ws-headers" class="form-label">{{ $t("Headers") }}</label>
                                        <textarea
                                            id="ws-headers"
                                            v-model="monitor.headers"
                                            class="form-control"
                                            :placeholder="headersPlaceholder"
                                        ></textarea>
                                    </div>
                                </template>

                                <!-- gRPC URL -->
                                <div v-if="monitor.type === 'grpc-keyword'" class="my-3">
                                    <label for="grpc-url" class="form-label">{{ $t("URL") }}</label>
                                    <input
                                        id="grpc-url"
                                        v-model="monitor.grpcUrl"
                                        type="text"
                                        class="form-control"
                                        required
                                    />
                                </div>

                                <!-- Push URL -->
                                <div v-if="monitor.type === 'push'" class="my-3">
                                    <label for="push-url" class="form-label">{{ $t("PushUrl") }}</label>
                                    <CopyableInput id="push-url" v-model="pushURL" type="url" disabled="disabled" />
                                    <div class="form-text">
                                        {{ $t("needPushEvery", [monitor.interval]) }}
                                        <br />
                                        {{ $t("pushOptionalParams", ["status, msg, ping"]) }}
                                    </div>
                                    <button class="btn btn-primary" type="button" @click="resetToken">
                                        {{ $t("Reset Token") }}
                                    </button>
                                </div>

                                <!-- Keyword -->
                                <div v-if="monitor.type === 'keyword' || monitor.type === 'grpc-keyword'" class="my-3">
                                    <label for="keyword" class="form-label">{{ $t("Keyword") }}</label>
                                    <input
                                        id="keyword"
                                        v-model="monitor.keyword"
                                        type="text"
                                        class="form-control"
                                        required
                                    />
                                    <div class="form-text">
                                        {{ $t("keywordDescription") }}
                                    </div>
                                </div>

                                <!-- Invert keyword -->
                                <div
                                    v-if="monitor.type === 'keyword' || monitor.type === 'grpc-keyword'"
                                    class="my-3 form-check"
                                >
                                    <input
                                        id="invert-keyword"
                                        v-model="monitor.invertKeyword"
                                        class="form-check-input"
                                        type="checkbox"
                                    />
                                    <label class="form-check-label" for="invert-keyword">
                                        {{ $t("Invert Keyword") }}
                                    </label>
                                    <div class="form-text">
                                        {{ $t("invertKeywordDescription") }}
                                    </div>
                                </div>

                                <!-- Remote Browser -->
                                <div v-if="monitor.type === 'real-browser'" class="my-3">
                                    <!-- Toggle -->
                                    <div class="my-3 form-check">
                                        <input
                                            id="toggle"
                                            v-model="remoteBrowsersToggle"
                                            class="form-check-input"
                                            type="checkbox"
                                        />
                                        <label class="form-check-label" for="toggle">
                                            {{ $t("useRemoteBrowser") }}
                                        </label>
                                        <div class="form-text">
                                            {{ $t("remoteBrowserToggle") }}
                                        </div>
                                    </div>
                                    <p
                                        v-if="goneSelection('remote_browser')"
                                        class="form-text text-warning"
                                        role="status"
                                    >
                                        {{ goneSelection("remote_browser") }}
                                    </p>

                                    <div v-if="remoteBrowsersToggle">
                                        <label for="remote-browser" class="form-label">
                                            {{ $t("Remote Browser") }}
                                        </label>
                                        <ActionSelect
                                            id="remote-browser"
                                            v-model="monitor.remote_browser"
                                            :action-aria-label="$t('openModalTo', [$t('Add a Remote Browser')])"
                                            :options="remoteBrowsersOptions"
                                            :error="remoteBrowserError"
                                            icon="plus"
                                            :action="() => $refs.remoteBrowserDialog.show()"
                                        />
                                    </div>
                                </div>

                                <!-- Game -->
                                <!-- GameDig only -->
                                <div v-if="monitor.type === 'gamedig'" class="my-3">
                                    <label for="game" class="form-label">{{ $t("Game") }}</label>
                                    <select id="game" v-model="monitor.game" class="form-select" required>
                                        <option v-for="game in gameList" :key="game.keys[0]" :value="game.keys[0]">
                                            {{ game.pretty }}
                                        </option>
                                    </select>
                                </div>

                                <template v-if="monitor.type === 'kafka-producer'">
                                    <!-- Kafka Brokers List -->
                                    <div class="my-3">
                                        <label for="kafkaProducerBrokers" class="form-label">
                                            {{ $t("Kafka Brokers") }}
                                        </label>
                                        <VueMultiselect
                                            id="kafkaProducerBrokers"
                                            v-model="monitor.kafkaProducerBrokers"
                                            :multiple="true"
                                            :options="[]"
                                            :placeholder="$t('Enter the list of brokers')"
                                            :tag-placeholder="$t('Press Enter to add broker')"
                                            :max-height="500"
                                            :taggable="true"
                                            :show-no-options="false"
                                            :close-on-select="false"
                                            :clear-on-select="false"
                                            :preserve-search="false"
                                            :preselect-first="false"
                                            @tag="addKafkaProducerBroker"
                                        ></VueMultiselect>
                                    </div>

                                    <!-- Kafka Topic Name -->
                                    <div class="my-3">
                                        <label for="kafkaProducerTopic" class="form-label">
                                            {{ $t("Kafka Topic Name") }}
                                        </label>
                                        <input
                                            id="kafkaProducerTopic"
                                            v-model="monitor.kafkaProducerTopic"
                                            type="text"
                                            class="form-control"
                                            required
                                        />
                                    </div>

                                    <!-- Kafka Producer Message -->
                                    <div class="my-3">
                                        <label for="kafkaProducerMessage" class="form-label">
                                            {{ $t("Kafka Producer Message") }}
                                        </label>
                                        <input
                                            id="kafkaProducerMessage"
                                            v-model="monitor.kafkaProducerMessage"
                                            type="text"
                                            class="form-control"
                                            required
                                        />
                                    </div>

                                    <!-- Kafka SSL -->
                                    <div class="my-3 form-check">
                                        <input
                                            id="kafkaProducerSsl"
                                            v-model="monitor.kafkaProducerSsl"
                                            class="form-check-input"
                                            type="checkbox"
                                        />
                                        <label class="form-check-label" for="kafkaProducerSsl">
                                            {{ $t("Enable Kafka SSL") }}
                                        </label>
                                    </div>

                                    <!-- Kafka SSL -->
                                    <div class="my-3 form-check">
                                        <input
                                            id="kafkaProducerAllowAutoTopicCreation"
                                            v-model="monitor.kafkaProducerAllowAutoTopicCreation"
                                            class="form-check-input"
                                            type="checkbox"
                                        />
                                        <label class="form-check-label" for="kafkaProducerAllowAutoTopicCreation">
                                            {{ $t("Enable Kafka Producer Auto Topic Creation") }}
                                        </label>
                                    </div>
                                </template>

                                <template v-if="monitor.type === 'rabbitmq'">
                                    <!-- RabbitMQ Nodes List -->
                                    <div class="my-3">
                                        <label for="rabbitmqNodes" class="form-label">
                                            {{ $t("RabbitMQ Nodes") }}
                                        </label>
                                        <VueMultiselect
                                            id="rabbitmqNodes"
                                            v-model="monitor.rabbitmqNodes"
                                            :required="true"
                                            :multiple="true"
                                            :options="[]"
                                            :placeholder="$t('Enter the list of nodes')"
                                            :tag-placeholder="$t('Press Enter to add node')"
                                            :max-height="500"
                                            :taggable="true"
                                            :show-no-options="false"
                                            :close-on-select="false"
                                            :clear-on-select="false"
                                            :preserve-search="false"
                                            :preselect-first="false"
                                            @tag="addRabbitmqNode"
                                        ></VueMultiselect>
                                        <div class="form-text">
                                            {{ $t("rabbitmqNodesDescription", ["https://node1.rabbitmq.com:15672"]) }}
                                        </div>
                                    </div>

                                    <div class="my-3">
                                        <label for="rabbitmqUsername" class="form-label">
                                            {{ $t("RabbitMQ Username") }}
                                        </label>
                                        <input
                                            id="rabbitmqUsername"
                                            v-model="monitor.rabbitmqUsername"
                                            type="text"
                                            required
                                            class="form-control"
                                        />
                                    </div>

                                    <div class="my-3">
                                        <label for="rabbitmqPassword" class="form-label">
                                            {{ $t("RabbitMQ Password") }}
                                        </label>
                                        <HiddenInput
                                            id="rabbitmqPassword"
                                            v-model="monitor.rabbitmqPassword"
                                            autocomplete="false"
                                            required="true"
                                        ></HiddenInput>
                                    </div>
                                </template>

                                <!-- Hostname -->
                                <!-- TCP Port / Ping / DNS / Steam / MQTT / Radius / Tailscale Ping / SNMP / SMTP / SIP Options only -->
                                <div
                                    v-if="
                                        monitor.type === 'port' ||
                                        monitor.type === 'ping' ||
                                        monitor.type === 'dns' ||
                                        monitor.type === 'steam' ||
                                        monitor.type === 'gamedig' ||
                                        monitor.type === 'mqtt' ||
                                        monitor.type === 'radius' ||
                                        monitor.type === 'tailscale-ping' ||
                                        monitor.type === 'smtp' ||
                                        monitor.type === 'snmp' ||
                                        monitor.type === 'sip-options'
                                    "
                                    class="my-3"
                                >
                                    <label for="hostname" class="form-label">{{ $t("Hostname") }}</label>
                                    <input
                                        id="hostname"
                                        v-model="monitor.hostname"
                                        type="text"
                                        class="form-control"
                                        required
                                        data-testid="hostname-input"
                                    />
                                    <div v-if="monitor.type === 'mqtt'" class="form-text">
                                        <i18n-t tag="p" keypath="mqttHostnameTip">
                                            <template #hostnameFormat>
                                                <code>[mqtt,mqtts,ws,wss]://hostname</code>
                                            </template>
                                        </i18n-t>
                                    </div>
                                </div>

                                <!-- Globalping -->
                                <template v-if="monitor.type === 'globalping'">
                                    <!-- Hostname -->
                                    <div v-if="monitor.subtype === 'ping' || monitor.subtype === 'dns'" class="my-3">
                                        <label for="hostname" class="form-label">{{ $t("Hostname") }}</label>
                                        <input
                                            id="hostname"
                                            v-model="monitor.hostname"
                                            type="text"
                                            class="form-control"
                                            :pattern="ipOrHostnameRegexPattern"
                                            required
                                            data-testid="hostname-input"
                                        />
                                        <div class="form-text">
                                            {{ $t("GlobalpingHostname") }}
                                        </div>
                                    </div>

                                    <div v-if="monitor.subtype === 'http'" class="my-3">
                                        <label for="url" class="form-label">{{ $t("URL") }}</label>
                                        <input
                                            id="url"
                                            v-model="monitor.url"
                                            type="url"
                                            class="form-control"
                                            pattern="https?://.+"
                                            required
                                            data-testid="url-input"
                                        />
                                        <div class="form-text">
                                            {{ $t("GlobalpingHostname") }}
                                        </div>
                                    </div>

                                    <!-- Location -->
                                    <div class="my-3">
                                        <label for="location" class="form-label">{{ $t("Location") }}</label>
                                        <input
                                            id="location"
                                            v-model="monitor.location"
                                            type="text"
                                            class="form-control"
                                            required
                                        />
                                        <i18n-t keypath="GlobalpingLocationDescription" tag="div" class="form-text">
                                            <template #plus>
                                                <code>+</code>
                                            </template>
                                            <template #amazonPlusGermany>
                                                <code>amazon+germany</code>
                                            </template>
                                            <template #comcastPlusCalifornia>
                                                <code>comcast+california</code>
                                            </template>
                                            <template #datacenter>
                                                <code>+datacenter</code>
                                            </template>
                                            <template #fullDocs>
                                                <a
                                                    href="https://github.com/jsdelivr/globalping?tab=readme-ov-file#basic-location-targeting-"
                                                    target="_blank"
                                                >
                                                    {{ $t("GlobalpingLocationDocs") }}
                                                </a>
                                            </template>
                                        </i18n-t>
                                    </div>

                                    <!-- IP Family -->
                                    <div class="my-3">
                                        <label for="ipFamily" class="form-label">{{ $t("Ip Family") }}</label>
                                        <select id="ipFamily" v-model="monitor.ipFamily" class="form-select">
                                            <option :value="null">{{ $t("auto-select") }}</option>
                                            <option value="ipv4">IPv4</option>
                                            <option value="ipv6">IPv6</option>
                                        </select>
                                        <div class="form-text">
                                            {{ $t("GlobalpingIpFamilyInfo") }}
                                        </div>
                                    </div>

                                    <div v-if="monitor.subtype === 'http' || monitor.subtype === 'dns'" class="my-3">
                                        <label for="dns_resolve_server" class="form-label">
                                            {{ $t("Resolver Server") }}
                                        </label>
                                        <input
                                            id="dns_resolve_server"
                                            v-model="monitor.dns_resolve_server"
                                            type="text"
                                            class="form-control"
                                        />
                                        <div class="form-text">
                                            {{ $t("GlobalpingResolverInfo") }}
                                        </div>
                                    </div>

                                    <!-- DNS -->
                                    <template v-if="monitor.subtype === 'dns'">
                                        <!-- Port -->
                                        <div class="my-3">
                                            <label for="port" class="form-label">{{ $t("Port") }}</label>
                                            <input
                                                id="port"
                                                v-model="monitor.port"
                                                type="number"
                                                class="form-control"
                                                required
                                                min="0"
                                                max="65535"
                                                step="1"
                                                value="53"
                                            />
                                            <div class="form-text">
                                                {{ $t("dnsPortDescription") }}
                                            </div>
                                        </div>

                                        <div class="my-3">
                                            <label for="dns_resolve_type" class="form-label">
                                                {{ $t("Resource Record Type") }}
                                            </label>

                                            <!-- :allow-empty="false" is not working, set a default value instead https://github.com/shentao/vue-multiselect/issues/336   -->
                                            <VueMultiselect
                                                id="dns_resolve_type"
                                                v-model="monitor.dns_resolve_type"
                                                :options="globalpingdnsresolvetypeoptions"
                                                :multiple="false"
                                                :close-on-select="true"
                                                :clear-on-select="false"
                                                :preserve-search="false"
                                                :placeholder="$t('Pick a RR-Type...')"
                                                :preselect-first="false"
                                                :max-height="500"
                                                :taggable="false"
                                                data-testid="resolve-type-select"
                                            ></VueMultiselect>

                                            <div class="form-text">
                                                {{ $t("rrtypeDescription") }}
                                            </div>
                                        </div>

                                        <div class="my-3">
                                            <label for="keyword" class="form-label">{{ $t("RecordMatch") }}</label>
                                            <input
                                                id="keyword"
                                                v-model="monitor.keyword"
                                                type="text"
                                                class="form-control"
                                            />
                                            <div class="form-text">
                                                {{ $t("RegexMatch") }}
                                            </div>
                                        </div>
                                    </template>

                                    <!-- Protocol -->
                                    <div class="my-3">
                                        <label for="protocol" class="form-label">{{ $t("Protocol") }}</label>
                                        <select id="protocol" v-model="monitor.protocol" class="form-select" required>
                                            <template v-if="monitor.subtype === 'ping'">
                                                <option value="ICMP">ICMP</option>
                                                <option value="TCP">TCP</option>
                                            </template>
                                            <template v-else-if="monitor.subtype === 'http'">
                                                <option :value="null">{{ $t("auto-select") }}</option>
                                                <option value="HTTP2">HTTP2</option>
                                            </template>
                                            <template v-else-if="monitor.subtype === 'dns'">
                                                <option value="UDP">UDP</option>
                                                <option value="TCP">TCP</option>
                                            </template>
                                        </select>
                                    </div>
                                </template>

                                <!-- Port -->
                                <!-- For TCP Port / Steam / MQTT / Radius Type / SNMP / SIP Options -->
                                <div
                                    v-if="
                                        monitor.type === 'port' ||
                                        monitor.type === 'steam' ||
                                        monitor.type === 'gamedig' ||
                                        monitor.type === 'mqtt' ||
                                        monitor.type === 'radius' ||
                                        monitor.type === 'smtp' ||
                                        monitor.type === 'snmp' ||
                                        monitor.type === 'sip-options' ||
                                        (monitor.type === 'globalping' &&
                                            monitor.subtype === 'ping' &&
                                            monitor.protocol === 'TCP')
                                    "
                                    class="my-3"
                                >
                                    <label for="port" class="form-label">{{ $t("Port") }}</label>
                                    <input
                                        id="port"
                                        v-model="monitor.port"
                                        type="number"
                                        class="form-control"
                                        required
                                        min="0"
                                        max="65535"
                                        step="1"
                                    />
                                </div>

                                <!-- Gamedig Token -->
                                <div v-if="monitor.type === 'gamedig'" class="my-3">
                                    <label for="gamedig-token" class="form-label">{{ $t("gamedigToken") }}</label>
                                    <input
                                        id="gamedig-token"
                                        v-model="monitor.gamedigToken"
                                        type="password"
                                        class="form-control"
                                        :placeholder="$t('gamedigToken')"
                                    />
                                    <div class="form-text">
                                        {{ $t("gamedigTokenDescription") }}
                                    </div>
                                </div>

                                <!-- SNMP Monitor Type -->
                                <div v-if="monitor.type === 'snmp'" class="my-3">
                                    <label for="snmp_community_string" class="form-label">
                                        {{ $t("Community String") }}
                                    </label>
                                    <!-- TODO: Rename monitor.radiusPassword to monitor.password for general use -->
                                    <HiddenInput
                                        id="snmp_community_string"
                                        v-model="monitor.radiusPassword"
                                        autocomplete="false"
                                        required="true"
                                        placeholder="public"
                                    ></HiddenInput>

                                    <div class="form-text">{{ $t("snmpCommunityStringHelptext") }}</div>
                                </div>

                                <div v-if="monitor.type === 'snmp'" class="my-3">
                                    <label for="snmp_oid" class="form-label">
                                        {{ $t("OID (Object Identifier)") }}
                                    </label>
                                    <input
                                        id="snmp_oid"
                                        v-model="monitor.snmpOid"
                                        :title="
                                            $t('Please enter a valid OID.') +
                                            ' ' +
                                            $t('Example:', ['1.3.6.1.4.1.9.6.1.101'])
                                        "
                                        type="text"
                                        class="form-control"
                                        pattern="^([0-2])((\.0)|(\.[1-9][0-9]*))*$"
                                        placeholder="1.3.6.1.4.1.9.6.1.101"
                                        required
                                    />
                                    <div class="form-text">{{ $t("snmpOIDHelptext") }}</div>
                                </div>

                                <div v-if="monitor.type === 'snmp'" class="my-3">
                                    <label for="snmp_version" class="form-label">{{ $t("SNMP Version") }}</label>
                                    <select id="snmp_version" v-model="monitor.snmpVersion" class="form-select">
                                        <option value="1">SNMPv1</option>
                                        <option value="2c">SNMPv2c</option>
                                        <option value="3">SNMPv3</option>
                                    </select>
                                </div>
                                <div v-if="monitor.type === 'snmp' && monitor.snmpVersion === '3'" class="my-3">
                                    <label for="snmp_v3_username" class="form-label">
                                        {{ $t("snmpV3Username") }}
                                    </label>

                                    <input
                                        id="snmp_v3_username"
                                        v-model="monitor.snmpV3Username"
                                        type="text"
                                        class="form-control"
                                        placeholder="SNMPv3 username"
                                        required
                                    />
                                </div>

                                <div v-if="monitor.type === 'smtp'" class="my-3">
                                    <label for="smtp_security" class="form-label">{{ $t("SMTP Security") }}</label>
                                    <select id="smtp_security" v-model="monitor.smtpSecurity" class="form-select">
                                        <option value="secure">SMTPS</option>
                                        <option value="nostarttls">{{ $t("Ignore STARTTLS") }}</option>
                                        <option value="starttls">{{ $t("Use STARTTLS") }}</option>
                                    </select>
                                    <div class="form-text">
                                        {{ $t("smtpHelpText") }}
                                    </div>
                                </div>

                                <div v-if="monitor.type === 'port'" class="my-3">
                                    <label for="port_security" class="form-label">{{ $t("SSL/TLS") }}</label>
                                    <select id="port_security" v-model="monitor.smtpSecurity" class="form-select">
                                        <option value="nostarttls">{{ $t("None") }}</option>
                                        <option value="secure">SSL</option>
                                        <option value="starttls">STARTTLS</option>
                                    </select>
                                </div>

                                <!-- Expected TLS Alert (for TCP monitor mTLS verification) -->
                                <template v-if="monitor.type === 'port'">
                                    <div class="my-3">
                                        <label for="expected_tls_alert" class="form-label">
                                            {{ $t("Expected TLS Alert") }}
                                        </label>
                                        <select
                                            id="expected_tls_alert"
                                            v-model="monitor.expectedTlsAlert"
                                            class="form-select"
                                        >
                                            <option value="none">{{ $t("None (Successful Connection)") }}</option>
                                            <!-- TLS alert names are from RFC 8446 spec and should NOT be translated -->
                                            <optgroup :label="$t('TLS Alerts')">
                                                <option value="certificate_required">certificate_required (116)</option>
                                                <option value="bad_certificate">bad_certificate (42)</option>
                                                <option value="certificate_unknown">certificate_unknown (46)</option>
                                                <option value="unknown_ca">unknown_ca (48)</option>
                                                <option value="access_denied">access_denied (49)</option>
                                                <option value="handshake_failure">handshake_failure (40)</option>
                                                <option value="certificate_expired">certificate_expired (45)</option>
                                                <option value="certificate_revoked">certificate_revoked (44)</option>
                                            </optgroup>
                                        </select>
                                        <i18n-t tag="div" class="form-text" keypath="expectedTlsAlertDescription">
                                            <template #code>
                                                <code>certificate_required</code>
                                            </template>
                                            <template #link>
                                                <a
                                                    href="https://www.rfc-editor.org/rfc/rfc8446#section-6.2"
                                                    target="_blank"
                                                    rel="noopener noreferrer"
                                                >
                                                    {{ $t("TLS Alert Spec") }}
                                                </a>
                                            </template>
                                        </i18n-t>
                                    </div>
                                </template>

                                <!-- Json Query -->
                                <!-- For Json Query / SNMP -->
                                <div v-if="monitor.type === 'json-query' || monitor.type === 'snmp'" class="my-3">
                                    <div class="my-2">
                                        <label for="jsonPath" class="form-label mb-0">
                                            {{ $t("Json Query Expression") }}
                                        </label>
                                        <i18n-t tag="div" class="form-text mb-2" keypath="jsonQueryDescription">
                                            <a href="https://jsonata.org/" target="_blank" rel="noopener noreferrer">
                                                jsonata.org
                                            </a>
                                            <a
                                                href="https://try.jsonata.org/"
                                                target="_blank"
                                                rel="noopener noreferrer"
                                            >
                                                {{ $t("playground") }}
                                            </a>
                                        </i18n-t>
                                        <input
                                            id="jsonPath"
                                            v-model="monitor.jsonPath"
                                            type="text"
                                            class="form-control"
                                            placeholder="$"
                                            required
                                        />
                                    </div>

                                    <div class="d-flex align-items-start">
                                        <div class="me-2">
                                            <label for="json_path_operator" class="form-label">
                                                {{ $t("Condition") }}
                                            </label>
                                            <select
                                                id="json_path_operator"
                                                v-model="monitor.jsonPathOperator"
                                                class="form-select me-3"
                                                required
                                            >
                                                <option value=">">&gt;</option>
                                                <option value=">=">&gt;=</option>
                                                <option value="<">&lt;</option>
                                                <option value="<=">&lt;=</option>
                                                <option value="!=">&#33;=</option>
                                                <option value="==">==</option>
                                                <option value="contains">contains</option>
                                            </select>
                                        </div>
                                        <div class="flex-grow-1">
                                            <label for="expectedValue" class="form-label">
                                                {{ $t("Expected Value") }}
                                            </label>
                                            <input
                                                v-if="
                                                    monitor.jsonPathOperator !== 'contains' &&
                                                    monitor.jsonPathOperator !== '==' &&
                                                    monitor.jsonPathOperator !== '!='
                                                "
                                                id="expectedValue"
                                                v-model="monitor.expectedValue"
                                                type="number"
                                                class="form-control"
                                                required
                                                step=".01"
                                            />
                                            <input
                                                v-else
                                                id="expectedValue"
                                                v-model="monitor.expectedValue"
                                                type="text"
                                                class="form-control"
                                                required
                                            />
                                        </div>
                                    </div>
                                </div>

                                <!-- DNS Resolver Server -->
                                <!-- For DNS Type -->
                                <template v-if="monitor.type === 'dns'">
                                    <div class="my-3">
                                        <label for="dns_resolve_server" class="form-label">
                                            {{ $t("Resolver Server(s)") }}
                                        </label>
                                        <input
                                            id="dns_resolve_server"
                                            v-model="monitor.dns_resolve_server"
                                            type="text"
                                            class="form-control"
                                            required
                                        />
                                        <div class="form-text">
                                            {{ $t("resolverserverDescription") }}
                                        </div>
                                    </div>

                                    <!-- Port -->
                                    <div class="my-3">
                                        <label for="port" class="form-label">{{ $t("Port") }}</label>
                                        <input
                                            id="port"
                                            v-model="monitor.port"
                                            type="number"
                                            class="form-control"
                                            required
                                            min="0"
                                            max="65535"
                                            step="1"
                                        />
                                        <div class="form-text">
                                            {{ $t("dnsPortDescription") }}
                                        </div>
                                    </div>

                                    <div class="my-3">
                                        <label for="dns_resolve_type" class="form-label">
                                            {{ $t("Resource Record Type") }}
                                        </label>

                                        <!-- :allow-empty="false" is not working, set a default value instead https://github.com/shentao/vue-multiselect/issues/336   -->
                                        <VueMultiselect
                                            id="dns_resolve_type"
                                            v-model="monitor.dns_resolve_type"
                                            :options="dnsresolvetypeOptions"
                                            :multiple="false"
                                            :close-on-select="true"
                                            :clear-on-select="false"
                                            :preserve-search="false"
                                            :placeholder="$t('Pick a RR-Type...')"
                                            :preselect-first="false"
                                            :max-height="500"
                                            :taggable="false"
                                            data-testid="resolve-type-select"
                                        ></VueMultiselect>

                                        <div class="form-text">
                                            {{ $t("rrtypeDescription") }}
                                        </div>
                                    </div>
                                </template>

                                <!-- Docker Container Name / ID -->
                                <!-- For Docker Type -->
                                <div v-if="monitor.type === 'docker'" class="my-3">
                                    <label for="docker_container" class="form-label">
                                        {{ $t("Container Name / ID") }}
                                    </label>
                                    <input
                                        id="docker_container"
                                        v-model="monitor.docker_container"
                                        type="text"
                                        class="form-control"
                                        required
                                    />
                                </div>

                                <!-- Docker Host -->
                                <!-- For Docker Type -->
                                <div v-if="monitor.type === 'docker'" class="my-3">
                                    <div class="mb-3">
                                        <label for="docker-host" class="form-label">{{ $t("Docker Host") }}</label>
                                        <ActionSelect
                                            id="docker-host"
                                            v-model="monitor.docker_host"
                                            :action-aria-label="$t('openModalTo', [$t('Setup Docker Host')])"
                                            :options="dockerHostOptionsList"
                                            :disabled="!hasDockerHosts && monitor.docker_host != null"
                                            :error="
                                                !hasDockerHosts && monitor.docker_host == null
                                                    ? $t('noDockerHostMsg')
                                                    : ''
                                            "
                                            :icon="'plus'"
                                            :action="() => $refs.dockerHostDialog.show()"
                                            :required="true"
                                        />
                                        <p
                                            v-if="goneSelection('docker_host')"
                                            class="form-text text-warning"
                                            role="status"
                                        >
                                            {{ goneSelection("docker_host") }}
                                        </p>
                                    </div>
                                </div>

                                <!-- MQTT -->
                                <!-- For MQTT Type -->
                                <template v-if="monitor.type === 'mqtt'">
                                    <div class="my-3">
                                        <label for="mqttUsername" class="form-label">MQTT {{ $t("Username") }}</label>
                                        <input
                                            id="mqttUsername"
                                            v-model="monitor.mqttUsername"
                                            type="text"
                                            class="form-control"
                                        />
                                    </div>

                                    <div class="my-3">
                                        <label for="mqttPassword" class="form-label">MQTT {{ $t("Password") }}</label>
                                        <HiddenInput
                                            id="mqttPassword"
                                            v-model="monitor.mqttPassword"
                                            autocomplete="new-password"
                                        />
                                    </div>

                                    <div class="my-3">
                                        <label for="mqttTopic" class="form-label">MQTT {{ $t("Topic") }}</label>
                                        <input
                                            id="mqttTopic"
                                            v-model="monitor.mqttTopic"
                                            type="text"
                                            class="form-control"
                                            required
                                        />
                                        <div class="form-text">
                                            {{ $t("topicExplanation") }}
                                        </div>
                                    </div>

                                    <div class="my-3">
                                        <label for="mqttWebsocketPath" class="form-label">
                                            {{ $t("mqttWebSocketPath") }}
                                        </label>
                                        <input
                                            v-if="/(mqtts?|wss?):\/\/.+/.test(monitor.hostname)"
                                            id="mqttWebsocketPath"
                                            v-model="monitor.mqttWebsocketPath"
                                            type="text"
                                            class="form-control"
                                        />
                                        <input v-else type="text" class="form-control" disabled />
                                        <div class="form-text">
                                            {{ $t("mqttWebsocketPathExplanation") }}
                                        </div>
                                    </div>

                                    <div class="my-3">
                                        <label for="mqttCheckType" class="form-label">
                                            MQTT {{ $t("Check Type") }}
                                        </label>
                                        <select
                                            id="mqttCheckType"
                                            v-model="monitor.mqttCheckType"
                                            class="form-select"
                                            required
                                        >
                                            <option value="keyword">{{ $t("Keyword") }}</option>
                                            <option value="json-query">{{ $t("Json Query") }}</option>
                                        </select>
                                    </div>

                                    <div v-if="monitor.mqttCheckType === 'keyword'" class="my-3">
                                        <label for="mqttSuccessKeyword" class="form-label">
                                            MQTT {{ $t("successKeyword") }}
                                        </label>
                                        <input
                                            id="mqttSuccessKeyword"
                                            v-model="monitor.mqttSuccessMessage"
                                            type="text"
                                            class="form-control"
                                        />
                                        <div class="form-text">
                                            {{ $t("successKeywordExplanation") }}
                                        </div>
                                    </div>

                                    <!-- Json Query -->
                                    <div v-if="monitor.mqttCheckType === 'json-query'" class="my-3">
                                        <label for="jsonPath" class="form-label">{{ $t("Json Query") }}</label>
                                        <input
                                            id="jsonPath"
                                            v-model="monitor.jsonPath"
                                            type="text"
                                            class="form-control"
                                            required
                                        />

                                        <i18n-t tag="div" class="form-text" keypath="jsonQueryDescription">
                                            <a href="https://jsonata.org/" target="_blank" rel="noopener noreferrer">
                                                jsonata.org
                                            </a>
                                            <a
                                                href="https://try.jsonata.org/"
                                                target="_blank"
                                                rel="noopener noreferrer"
                                            >
                                                {{ $t("here") }}
                                            </a>
                                        </i18n-t>
                                        <br />

                                        <label for="expectedValue" class="form-label">
                                            {{ $t("Expected Value") }}
                                        </label>
                                        <input
                                            id="expectedValue"
                                            v-model="monitor.expectedValue"
                                            type="text"
                                            class="form-control"
                                            required
                                        />
                                    </div>
                                </template>

                                <template v-if="monitor.type === 'radius'">
                                    <div class="my-3">
                                        <label for="radius_username" class="form-label">
                                            Radius {{ $t("Username") }}
                                        </label>
                                        <input
                                            id="radius_username"
                                            v-model="monitor.radiusUsername"
                                            type="text"
                                            class="form-control"
                                            required
                                        />
                                    </div>

                                    <div class="my-3">
                                        <label for="radius_password" class="form-label">
                                            Radius {{ $t("Password") }}
                                        </label>
                                        <HiddenInput
                                            id="radius_password"
                                            v-model="monitor.radiusPassword"
                                            autocomplete="new-password"
                                            :required="true"
                                        />
                                    </div>

                                    <div class="my-3">
                                        <label for="radius_secret" class="form-label">
                                            {{ $t("RadiusSecret") }}
                                        </label>
                                        <HiddenInput
                                            id="radius_secret"
                                            v-model="monitor.radiusSecret"
                                            autocomplete="new-password"
                                            :required="true"
                                        />
                                        <div class="form-text">{{ $t("RadiusSecretDescription") }}</div>
                                    </div>

                                    <div class="my-3">
                                        <label for="radius_called_station_id" class="form-label">
                                            {{ $t("RadiusCalledStationId") }}
                                        </label>
                                        <input
                                            id="radius_called_station_id"
                                            v-model="monitor.radiusCalledStationId"
                                            type="text"
                                            class="form-control"
                                            required
                                        />
                                        <div class="form-text">{{ $t("RadiusCalledStationIdDescription") }}</div>
                                    </div>

                                    <div class="my-3">
                                        <label for="radius_calling_station_id" class="form-label">
                                            {{ $t("RadiusCallingStationId") }}
                                        </label>
                                        <input
                                            id="radius_calling_station_id"
                                            v-model="monitor.radiusCallingStationId"
                                            type="text"
                                            class="form-control"
                                            required
                                        />
                                        <div class="form-text">{{ $t("RadiusCallingStationIdDescription") }}</div>
                                    </div>
                                </template>

                                <!-- SQL Server / PostgreSQL / MySQL / Oracle / Redis / MongoDB -->
                                <template
                                    v-if="
                                        monitor.type === 'sqlserver' ||
                                        monitor.type === 'postgres' ||
                                        monitor.type === 'mysql' ||
                                        monitor.type === 'oracledb' ||
                                        monitor.type === 'redis' ||
                                        monitor.type === 'mongodb'
                                    "
                                >
                                    <div class="my-3">
                                        <label for="connectionString" class="form-label">
                                            {{ $t("Connection String") }}
                                        </label>
                                        <input
                                            id="connectionString"
                                            v-model="monitor.databaseConnectionString"
                                            type="text"
                                            class="form-control"
                                            required
                                        />
                                    </div>
                                </template>

                                <template v-if="monitor.type === 'oracledb'">
                                    <div class="my-3">
                                        <label for="oracledb-user" class="form-label">{{ $t("Username") }}</label>
                                        <input
                                            id="oracledb-user"
                                            v-model="monitor.basic_auth_user"
                                            type="text"
                                            class="form-control"
                                            required
                                        />
                                    </div>

                                    <div class="my-3">
                                        <label for="oracledb-pass" class="form-label">{{ $t("Password") }}</label>
                                        <HiddenInput
                                            id="oracledb-pass"
                                            v-model="monitor.basic_auth_pass"
                                            autocomplete="new-password"
                                            :required="true"
                                        />
                                    </div>
                                </template>

                                <template v-if="monitor.type === 'system-service'">
                                    <div class="my-3">
                                        <label for="system-service-name" class="form-label">
                                            {{ $t("Service Name") }}
                                        </label>
                                        <input
                                            id="system-service-name"
                                            v-model="monitor.system_service_name"
                                            :title="$t('systemServiceNameDash')"
                                            type="text"
                                            class="form-control"
                                            pattern="[^\-].*"
                                            required
                                            placeholder="nginx"
                                        />

                                        <div class="form-text">
                                            <template v-if="$root.info.runtime.platform === 'linux'">
                                                {{
                                                    $t("systemServiceDescriptionLinux", {
                                                        service_name: monitor.system_service_name || "nginx",
                                                    })
                                                }}
                                            </template>
                                            <template v-else-if="$root.info.runtime.platform === 'win32'">
                                                {{
                                                    $t("systemServiceDescriptionWindows", {
                                                        service_name: monitor.system_service_name || "Dnscache",
                                                    })
                                                }}
                                            </template>
                                            <template v-else>
                                                {{
                                                    $t("systemServiceDescription", {
                                                        service_name: monitor.system_service_name || "nginx",
                                                    })
                                                }}
                                            </template>

                                            <template
                                                v-if="
                                                    !monitor.system_service_name ||
                                                    /^[a-zA-Z0-9_\.\@\ ][a-zA-Z0-9_\-\.\@\ ]*$/.test(
                                                        monitor.system_service_name
                                                    )
                                                "
                                            >
                                                <div v-if="$root.info.runtime.platform === 'linux'" class="mt-2">
                                                    <div>
                                                        <i18n-t keypath="systemServiceCommandHint" tag="span">
                                                            <template #command>
                                                                <code>
                                                                    systemctl is-active
                                                                    {{ monitor.system_service_name || "nginx" }}
                                                                </code>
                                                            </template>
                                                        </i18n-t>
                                                    </div>
                                                    <div class="text-secondary small">
                                                        {{ $t("systemServiceExpectedOutput", ["active"]) }}
                                                    </div>
                                                </div>
                                                <div v-else-if="$root.info.runtime.platform === 'win32'" class="mt-2">
                                                    <div>
                                                        <i18n-t keypath="systemServiceCommandHint" tag="span">
                                                            <template #command>
                                                                <code>
                                                                    (Get-Service -Name '{{
                                                                        (
                                                                            monitor.system_service_name || "Dnscache"
                                                                        ).replaceAll("'", "''")
                                                                    }}').Status
                                                                </code>
                                                            </template>
                                                        </i18n-t>
                                                    </div>
                                                    <div class="text-secondary small">
                                                        {{ $t("systemServiceExpectedOutput", ["Running"]) }}
                                                    </div>
                                                </div>
                                            </template>
                                        </div>
                                    </div>
                                </template>

                                <template v-if="monitor.type === 'mysql'">
                                    <div class="my-3">
                                        <label for="mysql-password" class="form-label">{{ $t("Password") }}</label>
                                        <!-- TODO: Rename monitor.radiusPassword to monitor.password for general use -->
                                        <HiddenInput
                                            id="mysql-password"
                                            v-model="monitor.radiusPassword"
                                            autocomplete="false"
                                        ></HiddenInput>
                                    </div>
                                </template>

                                <!-- SQL Server / PostgreSQL / MySQL / Oracle -->
                                <template
                                    v-if="
                                        monitor.type === 'sqlserver' ||
                                        monitor.type === 'postgres' ||
                                        monitor.type === 'mysql' ||
                                        monitor.type === 'oracledb'
                                    "
                                >
                                    <div class="my-3">
                                        <label for="sqlQuery" class="form-label">{{ $t("Query") }}</label>
                                        <textarea
                                            id="sqlQuery"
                                            v-model="monitor.databaseQuery"
                                            class="form-control"
                                            :placeholder="
                                                $t('Example:', [
                                                    monitor.type === 'oracledb' ? 'SELECT 1 FROM DUAL' : 'SELECT 1',
                                                ])
                                            "
                                        ></textarea>
                                    </div>
                                </template>

                                <!-- MongoDB -->
                                <template v-if="monitor.type === 'mongodb'">
                                    <div class="my-3">
                                        <label for="mongodbCommand" class="form-label">{{ $t("Command") }}</label>
                                        <textarea
                                            id="mongodbCommand"
                                            v-model="monitor.databaseQuery"
                                            class="form-control"
                                            :placeholder="$t('Example:', ['{ &quot;ping&quot;: 1 }'])"
                                        ></textarea>
                                        <i18n-t tag="div" class="form-text" keypath="mongodbCommandDescription">
                                            <template #documentation>
                                                <a
                                                    href="https://www.mongodb.com/docs/manual/reference/command/"
                                                    target="_blank"
                                                    rel="noopener noreferrer"
                                                >
                                                    {{ $t("documentationOf", ["MongoDB"]) }}
                                                </a>
                                            </template>
                                        </i18n-t>
                                    </div>
                                    <div class="my-3">
                                        <label for="jsonPath" class="form-label">{{ $t("Json Query") }}</label>
                                        <input
                                            id="jsonPath"
                                            v-model="monitor.jsonPath"
                                            type="text"
                                            class="form-control"
                                        />

                                        <i18n-t tag="div" class="form-text" keypath="jsonQueryDescription">
                                            <a href="https://jsonata.org/" target="_blank" rel="noopener noreferrer">
                                                jsonata.org
                                            </a>
                                            <a
                                                href="https://try.jsonata.org/"
                                                target="_blank"
                                                rel="noopener noreferrer"
                                            >
                                                {{ $t("here") }}
                                            </a>
                                        </i18n-t>
                                    </div>
                                    <div class="my-3">
                                        <label for="expectedValue" class="form-label">
                                            {{ $t("Expected Value") }}
                                        </label>
                                        <input
                                            id="expectedValue"
                                            v-model="monitor.expectedValue"
                                            type="text"
                                            class="form-control"
                                        />
                                    </div>
                                </template>

                                <!-- Conditions -->
                                <EditMonitorConditions
                                    v-if="supportsConditions && conditionVariables.length > 0"
                                    v-model="monitor.conditions"
                                    :condition-variables="conditionVariables"
                                    class="my-3"
                                />

                                <EditMonitorHeartbeatSettings
                                    :monitor="monitor"
                                    :low-interval-confirmation="lowIntervalConfirmation"
                                    @finish-update-interval="finishUpdateInterval"
                                />

                                <EditMonitorAdvanced
                                    :monitor="monitor"
                                    :domain-expiry-unsupported-reason="domainExpiryUnsupportedReason"
                                    :accepted-status-code-options="acceptedStatusCodeOptions"
                                    :accepted-websocket-code-options="acceptedWebsocketCodeOptions"
                                />

                                <!-- Parent Monitor -->
                                <div class="my-3">
                                    <label for="monitorGroupSelector" class="form-label">
                                        {{ $t("Monitor Group") }}
                                    </label>
                                    <ActionSelect
                                        id="monitorGroupSelector"
                                        v-model="monitor.parent"
                                        :action-aria-label="$t('openModalTo', [$t('setup a new monitor group')])"
                                        :options="parentMonitorOptionsList"
                                        :disabled="
                                            processing ||
                                            (sortedGroupMonitorList.length === 0 && draftGroupName == null)
                                        "
                                        :action-disabled="processing"
                                        :icon="'plus'"
                                        :action="() => $refs.createGroupDialog.show()"
                                    />
                                    <p v-if="goneSelection('parent')" class="form-text text-warning" role="status">
                                        {{ goneSelection("parent") }}
                                    </p>
                                </div>

                                <!-- Description -->
                                <div class="my-3">
                                    <label for="description" class="form-label">{{ $t("Description") }}</label>
                                    <input
                                        id="description"
                                        v-model="monitor.description"
                                        type="text"
                                        class="form-control"
                                    />
                                    <div class="form-text">{{ $t("descriptionHelpText") }}</div>
                                </div>

                                <div class="my-3">
                                    <tags-manager ref="tagsManager" :pre-selected-tags="monitor.tags"></tags-manager>
                                </div>
                            </div>

                            <div class="col-md-6">
                                <div v-if="isMobile" class="mt-3" />

                                <!-- Notifications -->
                                <EditMonitorNotifications
                                    :monitor="monitor"
                                    @setup-notification="$refs.notificationDialog.show()"
                                    @edit-notification="$refs.notificationDialog.show($event)"
                                />

                                <EditMonitorWebsocketAuth :monitor="monitor" />

                                <!-- Proxies -->
                                <div
                                    v-if="
                                        monitor.type === 'http' ||
                                        monitor.type === 'keyword' ||
                                        monitor.type === 'json-query'
                                    "
                                >
                                    <h2 class="mt-5 mb-2">{{ $t("Proxy") }}</h2>
                                    <p v-if="supportedHttpProxyList.length === 0">
                                        {{ $t("Not available, please setup.") }}
                                    </p>

                                    <div v-if="supportedHttpProxyList.length > 0" class="form-check my-3">
                                        <input
                                            id="proxy-disable"
                                            v-model="monitor.proxyId"
                                            :value="null"
                                            name="proxy"
                                            class="form-check-input"
                                            type="radio"
                                        />
                                        <label class="form-check-label" for="proxy-disable">
                                            {{ $t("No Proxy") }}
                                        </label>
                                    </div>

                                    <div
                                        v-for="proxy in supportedHttpProxyList"
                                        :key="proxy.id"
                                        class="form-check my-3"
                                    >
                                        <input
                                            :id="`proxy-${proxy.id}`"
                                            v-model="monitor.proxyId"
                                            :value="proxy.id"
                                            name="proxy"
                                            class="form-check-input"
                                            type="radio"
                                            :disabled="monitor.ignoreTls && proxy.protocol === 'https'"
                                        />

                                        <label class="form-check-label" :for="`proxy-${proxy.id}`">
                                            {{ proxy.host }}:{{ proxy.port }} ({{ proxy.protocol }})
                                            <a href="#" @click="$refs.proxyDialog.show(proxy.id)">
                                                {{ $t("Edit") }}
                                            </a>
                                        </label>

                                        <span v-if="proxy.default === true" class="badge bg-primary ms-2">
                                            {{ $t("default") }}
                                        </span>
                                    </div>

                                    <p v-if="goneSelection('proxyId')" class="form-text text-warning" role="status">
                                        {{ goneSelection("proxyId") }}
                                    </p>
                                    <div v-if="unsupportedHttpProxy" class="form-text text-warning">
                                        {{ $t("socksProxyHttpUnsupported") }}
                                    </div>
                                    <div
                                        v-if="
                                            monitor.ignoreTls &&
                                            supportedHttpProxyList.some(
                                                (proxy) => proxy.id === monitor.proxyId && proxy.protocol === 'https'
                                            )
                                        "
                                        class="form-text text-warning"
                                    >
                                        {{ $t("httpsProxyIgnoreTlsUnsupported") }}
                                    </div>

                                    <button
                                        class="btn btn-primary me-2"
                                        type="button"
                                        @click="$refs.proxyDialog.show()"
                                    >
                                        {{ $t("Setup Proxy") }}
                                    </button>
                                </div>

                                <!-- Kafka SASL Options -->
                                <!-- Kafka Producer only -->
                                <template v-if="monitor.type === 'kafka-producer'">
                                    <h2 class="mt-5 mb-2">{{ $t("Kafka SASL Options") }}</h2>
                                    <div class="my-3">
                                        <label class="form-label" for="kafkaProducerSaslMechanism">
                                            {{ $t("Mechanism") }}
                                        </label>
                                        <VueMultiselect
                                            id="kafkaProducerSaslMechanism"
                                            v-model="monitor.kafkaProducerSaslOptions.mechanism"
                                            :options="kafkaSaslMechanismOptions"
                                            :multiple="false"
                                            :clear-on-select="false"
                                            :preserve-search="false"
                                            :placeholder="$t('Pick a SASL Mechanism...')"
                                            :preselect-first="false"
                                            :max-height="500"
                                            :allow-empty="false"
                                            :taggable="false"
                                        ></VueMultiselect>
                                    </div>
                                    <div v-if="monitor.kafkaProducerSaslOptions.mechanism !== 'None'">
                                        <div v-if="monitor.kafkaProducerSaslOptions.mechanism !== 'aws'" class="my-3">
                                            <label for="kafkaProducerSaslUsername" class="form-label">
                                                {{ $t("Username") }}
                                            </label>
                                            <input
                                                id="kafkaProducerSaslUsername"
                                                v-model="monitor.kafkaProducerSaslOptions.username"
                                                type="text"
                                                autocomplete="kafkaProducerSaslUsername"
                                                class="form-control"
                                            />
                                        </div>
                                        <div v-if="monitor.kafkaProducerSaslOptions.mechanism !== 'aws'" class="my-3">
                                            <label for="kafkaProducerSaslPassword" class="form-label">
                                                {{ $t("Password") }}
                                            </label>
                                            <HiddenInput
                                                id="kafkaProducerSaslPassword"
                                                v-model="monitor.kafkaProducerSaslOptions.password"
                                                autocomplete="kafkaProducerSaslPassword"
                                            />
                                        </div>
                                        <div v-if="monitor.kafkaProducerSaslOptions.mechanism === 'aws'" class="my-3">
                                            <label for="kafkaProducerSaslAuthorizationIdentity" class="form-label">
                                                {{ $t("Authorization Identity") }}
                                            </label>
                                            <input
                                                id="kafkaProducerSaslAuthorizationIdentity"
                                                v-model="monitor.kafkaProducerSaslOptions.authorizationIdentity"
                                                type="text"
                                                autocomplete="kafkaProducerSaslAuthorizationIdentity"
                                                class="form-control"
                                                required
                                            />
                                        </div>
                                        <div v-if="monitor.kafkaProducerSaslOptions.mechanism === 'aws'" class="my-3">
                                            <label for="kafkaProducerSaslAccessKeyId" class="form-label">
                                                {{ $t("AccessKey Id") }}
                                            </label>
                                            <input
                                                id="kafkaProducerSaslAccessKeyId"
                                                v-model="monitor.kafkaProducerSaslOptions.accessKeyId"
                                                type="text"
                                                autocomplete="kafkaProducerSaslAccessKeyId"
                                                class="form-control"
                                                required
                                            />
                                        </div>
                                        <div v-if="monitor.kafkaProducerSaslOptions.mechanism === 'aws'" class="my-3">
                                            <label for="kafkaProducerSaslSecretAccessKey" class="form-label">
                                                {{ $t("Secret AccessKey") }}
                                            </label>
                                            <HiddenInput
                                                id="kafkaProducerSaslSecretAccessKey"
                                                v-model="monitor.kafkaProducerSaslOptions.secretAccessKey"
                                                autocomplete="kafkaProducerSaslSecretAccessKey"
                                                :required="true"
                                            />
                                        </div>
                                        <div v-if="monitor.kafkaProducerSaslOptions.mechanism === 'aws'" class="my-3">
                                            <label for="kafkaProducerSaslSessionToken" class="form-label">
                                                {{ $t("Session Token") }}
                                            </label>
                                            <HiddenInput
                                                id="kafkaProducerSaslSessionToken"
                                                v-model="monitor.kafkaProducerSaslOptions.sessionToken"
                                                autocomplete="kafkaProducerSaslSessionToken"
                                            />
                                        </div>
                                    </div>
                                </template>

                                <EditMonitorHttpOptions
                                    :monitor="monitor"
                                    :body-placeholder="bodyPlaceholder"
                                    :headers-placeholder="headersPlaceholder"
                                />

                                <EditMonitorGlobalpingHttpOptions
                                    v-model:response-check="responseCheck"
                                    :monitor="monitor"
                                    :headers-placeholder="headersPlaceholder"
                                />

                                <!-- gRPC Options -->
                                <template v-if="monitor.type === 'grpc-keyword'">
                                    <!-- Proto service enable TLS -->
                                    <h2 class="mt-5 mb-2">{{ $t("GRPC Options") }}</h2>
                                    <div class="my-3 form-check">
                                        <input
                                            id="grpc-enable-tls"
                                            v-model="monitor.grpcEnableTls"
                                            class="form-check-input"
                                            type="checkbox"
                                            value=""
                                        />
                                        <label class="form-check-label" for="grpc-enable-tls">
                                            {{ $t("Enable TLS") }}
                                        </label>
                                        <div class="form-text">
                                            {{ $t("enableGRPCTls") }}
                                        </div>
                                    </div>
                                    <!-- Proto service name data -->
                                    <div class="my-3">
                                        <label for="grpc-service-name" class="form-label">
                                            {{ $t("Proto Service Name") }}
                                        </label>
                                        <input
                                            id="grpc-service-name"
                                            v-model="monitor.grpcServiceName"
                                            type="text"
                                            class="form-control"
                                            :placeholder="protoServicePlaceholder"
                                            required
                                        />
                                    </div>

                                    <!-- Proto method data -->
                                    <div class="my-3">
                                        <label for="grpc-method" class="form-label">{{ $t("Proto Method") }}</label>
                                        <input
                                            id="grpc-method"
                                            v-model="monitor.grpcMethod"
                                            type="text"
                                            class="form-control"
                                            :placeholder="protoMethodPlaceholder"
                                            required
                                        />
                                        <div class="form-text">
                                            {{ $t("grpcMethodDescription") }}
                                        </div>
                                    </div>

                                    <!-- Proto data -->
                                    <div class="my-3">
                                        <label for="protobuf" class="form-label">{{ $t("Proto Content") }}</label>
                                        <textarea
                                            id="protobuf"
                                            v-model="monitor.grpcProtobuf"
                                            class="form-control"
                                            :placeholder="protoBufDataPlaceholder"
                                        ></textarea>
                                    </div>

                                    <!-- Body -->
                                    <div class="my-3">
                                        <label for="body" class="form-label">{{ $t("Body") }}</label>
                                        <textarea
                                            id="body"
                                            v-model="monitor.grpcBody"
                                            class="form-control"
                                            :placeholder="bodyPlaceholder"
                                        ></textarea>
                                    </div>
                                </template>
                            </div>
                        </div>

                        <div class="fixed-bottom-bar p-3">
                            <button
                                id="monitor-submit-btn"
                                class="btn btn-primary"
                                type="submit"
                                :disabled="processing"
                                data-testid="save-button"
                            >
                                {{ $t("Save") }}
                            </button>
                        </div>
                    </div>
                </form>
            </LockedWhileLoading>

            <NotificationDialog ref="notificationDialog" @added="addedNotification" />
            <DockerHostDialog ref="dockerHostDialog" @added="addedDockerHost" />
            <ProxyDialog ref="proxyDialog" @added="addedProxy" />
            <CreateGroupDialog ref="createGroupDialog" @added="addedDraftGroup" />
            <RemoteBrowserDialog ref="remoteBrowserDialog" @added="addedRemoteBrowser" />
            <Confirm
                ref="confirmLowIntervalValue"
                btn-style="btn-danger"
                :yes-text="$t('Confirm')"
                :no-text="$t('Cancel')"
                @yes="handleIntervalConfirm"
            >
                <p>{{ $t("lowIntervalWarning") }}</p>
                <p>{{ $t("Please use this option carefully!") }}</p>
            </Confirm>
        </div>
    </transition>
</template>

<script>
import { request } from "@/composables/requests";
import VueMultiselect from "vue-multiselect";
import { useToast } from "vue-toastification";
import ActionSelect from "@/components/ActionSelect.vue";
import CopyableInput from "@/components/CopyableInput.vue";
import CreateGroupDialog from "@/components/CreateGroupDialog.vue";
import Confirm from "@/components/Confirm.vue";
import NotificationDialog from "@/components/NotificationDialog.vue";
import DockerHostDialog from "@/components/DockerHostDialog.vue";
import RemoteBrowserDialog from "@/components/RemoteBrowserDialog.vue";
import ProxyDialog from "@/components/ProxyDialog.vue";
import TagsManager from "@/components/TagsManager.vue";
import LockedWhileLoading from "@/components/LockedWhileLoading.vue";
import NotFoundState from "@/components/NotFoundState.vue";
import { withoutDeletedNotifications, withoutHiddenFields } from "@/util/monitor-payload";
import { deletedSelections, seenEntries, selectableEntries } from "@/util/selectable-entries";
import { MAX_INTERVAL_SECOND, MIN_INTERVAL_SECOND, TYPES_WITH_DOMAIN_EXPIRY_SUPPORT_VIA_FIELD } from "@/constants";
import { genSecret } from "@/util/random";
import {
    describeSettings,
    emptySetting,
    findMissingList,
    initialSetting,
    labelOfSetting,
} from "@/util/unreadable-settings";
import HiddenInput from "@/components/HiddenInput.vue";
import EditMonitorConditions from "@/components/EditMonitorConditions.vue";
import EditMonitorNotifications from "@/components/edit-monitor/EditMonitorNotifications.vue";
import EditMonitorHeartbeatSettings from "@/components/edit-monitor/EditMonitorHeartbeatSettings.vue";
import EditMonitorAdvanced from "@/components/edit-monitor/EditMonitorAdvanced.vue";
import EditMonitorWebsocketAuth from "@/components/edit-monitor/EditMonitorWebsocketAuth.vue";
import EditMonitorHttpOptions from "@/components/edit-monitor/EditMonitorHttpOptions.vue";
import EditMonitorGlobalpingHttpOptions from "@/components/edit-monitor/EditMonitorGlobalpingHttpOptions.vue";

const toast = useToast();

const pushTokenLength = 32;

const IPV4_PATTERN = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;
const HOSTNAME_LABEL_PATTERN = /^[a-zA-Z0-9_](?:[a-zA-Z0-9-_]{0,61}[a-zA-Z0-9_])?$/;

function isHostnameIP(hostname) {
    if (typeof hostname !== "string" || hostname.includes("/")) {
        return false;
    }

    if (IPV4_PATTERN.test(hostname)) {
        return true;
    }

    try {
        new URL(`http://[${hostname}]`);
        return hostname.includes(":");
    } catch {
        return false;
    }
}

function isMonitorHostname(hostname, { allowWildcard = false } = {}) {
    if (typeof hostname !== "string" || hostname.length === 0) {
        return false;
    }

    let host = hostname;
    if (host.endsWith(".")) {
        host = host.slice(0, -1);
    }

    if (host.length === 0) {
        return false;
    }

    for (const label of host.split(".")) {
        if (label.length === 0) {
            return false;
        }

        if (allowWildcard && label === "*") {
            continue;
        }

        if (!HOSTNAME_LABEL_PATTERN.test(label)) {
            return false;
        }
    }

    return true;
}

const defaultValueList = {
    http: {
        url: "https://",
        accepted_statuscodes: ["200-299"],
    },
    "websocket-upgrade": {
        url: "wss://",
        accepted_statuscodes: ["1000"],
    },
};

/** Timeouts in seconds that differ from `monitorDefaults.timeout`. SNMP is not expected to cross the internet. */
const defaultTimeouts = {
    snmp: 5,
    ping: 10,
    "kafka-producer": 1,
};

const monitorDefaults = {
    type: "http",
    name: "",
    parent: null,
    url: defaultValueList.http.url,
    wsSubprotocol: "",
    method: "GET",
    protocol: null,
    location: "world",
    ipFamily: null,
    interval: 60,
    timeout: 48,
    retryInterval: 60,
    maxretries: 0,
    retryOnlyOnStatusCodeFailure: false,
    notificationIDList: {},
    ignoreTls: false,
    upsideDown: false,
    expiryNotification: false,
    domainExpiryNotification: true,
    maxredirects: 10,
    accepted_statuscodes: defaultValueList.http.accepted_statuscodes,
    saveResponse: false,
    saveErrorResponse: true,
    responseMaxLength: 1024,
    dns_resolve_type: "A",
    dns_resolve_server: "",
    docker_container: "",
    docker_host: null,
    proxyId: null,
    basic_auth_user: "",
    basic_auth_pass: "",
    bearer_token: "",
    mqttUsername: "",
    mqttPassword: "",
    mqttTopic: "",
    mqttWebsocketPath: "",
    mqttSuccessMessage: "",
    mqttCheckType: "keyword",
    authMethod: null,
    oauth_auth_method: "client_secret_basic",
    httpBodyEncoding: "json",
    kafkaProducerBrokers: [],
    kafkaProducerSaslOptions: {
        mechanism: "None",
    },
    cacheBust: false,
    kafkaProducerSsl: false,
    kafkaProducerAllowAutoTopicCreation: false,
    gamedigGivenPortOnly: true,
    gamedigToken: "",
    remote_browser: null,
    screenshot_delay: 0,
    rabbitmqNodes: [],
    rabbitmqUsername: "",
    rabbitmqPassword: "",
    conditions: [],
    system_service_name: "",
};

import { useMobile } from "@/composables/useMobile";

/**
 * If the monitor shows an HTTP URL, put the default one in the place of none or the untouched one of WebSocket Upgrade
 * @param {{ type?: string, subtype?: string, url?: ?string }} monitor Monitor of the form
 * @returns {void}
 */
function replaceWebsocketUrl(monitor) {
    const showsHttpUrl =
        ["http", "keyword", "json-query", "real-browser"].includes(monitor.type) ||
        (monitor.type === "globalping" && monitor.subtype === "http");
    if (!showsHttpUrl) {
        return;
    }
    if (!monitor.url || monitor.url === defaultValueList["websocket-upgrade"].url) {
        monitor.url = defaultValueList.http.url;
    }
}

export default {
    setup() {
        return {
            ...useMobile(),
        };
    },
    components: {
        HiddenInput,
        ActionSelect,
        ProxyDialog,
        CopyableInput,
        CreateGroupDialog,
        Confirm,
        NotificationDialog,
        DockerHostDialog,
        RemoteBrowserDialog,
        TagsManager,
        LockedWhileLoading,
        NotFoundState,
        VueMultiselect,
        EditMonitorConditions,
        EditMonitorNotifications,
        EditMonitorHeartbeatSettings,
        EditMonitorAdvanced,
        EditMonitorWebsocketAuth,
        EditMonitorHttpOptions,
        EditMonitorGlobalpingHttpOptions,
    },

    data() {
        return {
            minInterval: MIN_INTERVAL_SECOND,
            maxInterval: MAX_INTERVAL_SECOND,
            processing: false,
            /** Why the saved monitor could not be loaded. There is nothing to edit then. */
            loadError: null,
            /** The route whose saved monitor is on the form. */
            loadedPath: /** @type {string | null} */ (null),
            monitor: {
                notificationIDList: {},
                // Do not add default value here, please check init() method
            },
            domainExpiryUnsupportedReason: null,
            checkDomainDebounce: null,
            requestGeneration: 0,
            checkDomainGeneration: 0,
            acceptedStatusCodeOptions: [],
            acceptedWebsocketCodeOptions: [],
            dnsresolvetypeOptions: [],
            globalpingdnsresolvetypeoptions: [],
            kafkaSaslMechanismOptions: [],
            gameList: null,
            connectionStringTemplates: {
                sqlserver:
                    "Server=<hostname>,1433;Database=<your database>;User Id=<your user id>;Password=<your password>;Encrypt=true;TrustServerCertificate=false",
                postgres: "postgres://username:password@host:port/database",
                mysql: "mysql://username:password@host:port/database",
                oracledb: "localhost:1521/FREEPDB1",
                redis: "redis://user:password@host:port",
                mongodb: "mongodb://username:password@host:port/database",
            },
            draftGroupName: null,
            /** The new monitor, if it is stored but some of its tags are not. The next save changes it. */
            savedMonitorID: /** @type {number | null} */ (null),
            /** What a Globalping HTTP monitor looks for in the response, or undefined for every other monitor. */
            responseCheck: /** @type {"keyword" | "json-query" | null | undefined} */ (undefined),
            // Names of settings that the server could not read, until the user replaces them.
            unreadableSettings: [],
            remoteBrowsersEnabled: false,
            // Names of selected entries that were deleted while the form was open, by field.
            goneSelections: {},
            // Every entry that a list has had since the form opened, by field.
            seenEntries: null,
            // Whether the list with the default proxy of a new monitor is still to come.
            awaitsDefaultProxy: false,
            lowIntervalConfirmation: {
                confirmed: false,
                editedValue: false,
            },
        };
    },

    computed: {
        unreadableSettingNames() {
            return describeSettings(this.unreadableSettings, (key) => this.$t(key));
        },

        defaultFriendlyName() {
            if (this.monitor.hostname) {
                return this.monitor.hostname;
            }
            if (this.monitor.system_service_name) {
                return this.monitor.system_service_name;
            }
            if (this.monitor.url) {
                if (this.monitor.url !== "http://" && this.monitor.url !== "https://") {
                    // Ensure monitor without a URL is not affected by invisible URL.
                    try {
                        const url = new URL(this.monitor.url);
                        return url.hostname;
                    } catch (e) {
                        return this.monitor.url.replace(/https?:\/\//, "");
                    }
                }
            }
            // Default placeholder if neither hostname nor URL is available
            return this.$t("defaultFriendlyName");
        },

        showDomainExpiryNotification() {
            return this.monitor.type in TYPES_WITH_DOMAIN_EXPIRY_SUPPORT_VIA_FIELD;
        },

        /**
         * Whether the list of this login has arrived. A request before the login is refused.
         * @this {{ appStore: { monitorListReceived: boolean } }}
         * @returns {boolean} Whether it has arrived
         */
        monitorListReceived() {
            return this.appStore.monitorListReceived;
        },

        /** Whether Edit or Clone still waits for the saved monitor, which would replace anything entered before. */
        isLoading() {
            return (this.isEdit || this.isClone) && this.loadedPath !== this.$route.fullPath;
        },

        pageName() {
            let name = "Add New Monitor";
            if (this.isClone) {
                name = "Clone Monitor";
            } else if (this.isEdit) {
                name = "Edit";
            }
            return this.$t(name);
        },

        /**
         * @this {{ $root: { remoteBrowserList: Array<{ id: number, name: string }> }, $t: (key: string) => string }}
         * @returns {Array<{ label: string, value: number | null }>} Options, or why there are none
         */
        remoteBrowsersOptions() {
            if (this.$root.remoteBrowserList.length === 0) {
                return [{ label: this.$t("noRemoteBrowserMsg"), value: null }];
            }
            return this.$root.remoteBrowserList.map((browser) => {
                return {
                    label: browser.name,
                    value: browser.id,
                };
            });
        },

        /**
         * A stored remote browser that is not in the list is left to the server.
         * @this {{ monitor: { remote_browser?: number | null }, $root: { remoteBrowserList: Array<{ id: number }> }, $t: (key: string) => string }}
         * @returns {string} Why the monitor cannot be saved with a remote browser
         */
        remoteBrowserError() {
            if (this.monitor.remote_browser != null) {
                return "";
            }
            return this.$t(this.$root.remoteBrowserList.length > 0 ? "remoteBrowserRequired" : "noRemoteBrowserMsg");
        },

        remoteBrowsersToggle: {
            get() {
                return this.remoteBrowsersEnabled || this.monitor.remote_browser != null;
            },
            set(value) {
                if (value) {
                    this.remoteBrowsersEnabled = true;
                    if (this.monitor.remote_browser == null && this.$root.remoteBrowserList.length > 0) {
                        // set a default remote browser if there is one. Otherwise, the user will have to select one manually.
                        this.monitor.remote_browser = this.$root.remoteBrowserList[0].id;
                    }
                } else {
                    this.remoteBrowsersEnabled = false;
                    this.monitor.remote_browser = null;
                }
            },
        },

        isAdd() {
            return this.$route.path === "/add";
        },

        isClone() {
            return this.$route.path.startsWith("/clone");
        },

        isEdit() {
            return this.$route.path.startsWith("/edit");
        },

        pushURL() {
            return this.appStore.baseURL + "/api/push/" + this.monitor.pushToken + "?status=up&msg=OK&ping=";
        },

        protoServicePlaceholder() {
            return this.$t("Example:", ["Health"]);
        },

        protoMethodPlaceholder() {
            return this.$t("Example:", ["check"]);
        },

        protoBufDataPlaceholder() {
            return this.$t("Example:", [
                `
syntax = "proto3";

package grpc.health.v1;

service Health {
  rpc Check(HealthCheckRequest) returns (HealthCheckResponse);
  rpc Watch(HealthCheckRequest) returns (stream HealthCheckResponse);
}

message HealthCheckRequest {
  string service = 1;
}

message HealthCheckResponse {
  enum ServingStatus {
    UNKNOWN = 0;
    SERVING = 1;
    NOT_SERVING = 2;
    SERVICE_UNKNOWN = 3;  // Used only by the Watch method.
  }
  ServingStatus status = 1;
}
            `,
            ]);
        },

        bodyPlaceholder() {
            if (this.monitor && this.monitor.httpBodyEncoding && this.monitor.httpBodyEncoding === "xml") {
                return this.$t("Example:", [
                    `
<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Body>
    <Service>Status</Service>
  </soap:Body>
</soap:Envelope>`,
                ]);
            }
            if (this.monitor && this.monitor.httpBodyEncoding === "form") {
                return this.$t("Example:", ["key1=value1&key2=value2"]);
            }
            return this.$t("Example:", [
                `
{
    "key": "value"
}`,
            ]);
        },

        headersPlaceholder() {
            return this.$t("Example:", [
                `
{
    "HeaderName": "HeaderValue"
}`,
            ]);
        },

        currentGameObject() {
            if (this.gameList) {
                for (let game of this.gameList) {
                    if (game.keys[0] === this.monitor.game) {
                        return game;
                    }
                }
            }
            return null;
        },

        // Filter result by active state, weight and alphabetical
        // Only return groups which arent't itself and one of its decendants
        sortedGroupMonitorList() {
            let result = Object.values(this.$root.monitorList);

            // Only groups, not itself, not a decendant
            result = result.filter(
                (monitor) =>
                    monitor.type === "group" &&
                    monitor.id !== this.monitor.id &&
                    !this.monitor.childrenIDs?.includes(monitor.id)
            );

            // Filter result by active state, weight and alphabetical
            result.sort((m1, m2) => {
                if (m1.active !== m2.active) {
                    if (m1.active === 0) {
                        return 1;
                    }

                    if (m2.active === 0) {
                        return -1;
                    }
                }

                if (m1.weight !== m2.weight) {
                    if (m1.weight > m2.weight) {
                        return -1;
                    }

                    if (m1.weight < m2.weight) {
                        return 1;
                    }
                }

                return m1.pathName.localeCompare(m2.pathName);
            });

            return result;
        },

        /**
         * Generates the parent monitor options list based on the sorted group monitor list and draft group name.
         * @returns {Array} The parent monitor options list.
         */
        parentMonitorOptionsList() {
            let list = [];
            if (this.sortedGroupMonitorList.length === 0 && this.draftGroupName == null) {
                list = [
                    {
                        label: this.$t("noGroupMonitorMsg"),
                        value: null,
                    },
                ];
            } else {
                list = [
                    {
                        label: this.$t("None"),
                        value: null,
                    },
                    ...this.sortedGroupMonitorList.map((monitor) => {
                        return {
                            label: monitor.pathName,
                            value: monitor.id,
                        };
                    }),
                ];
            }

            if (this.draftGroupName != null) {
                list = [
                    {
                        label: this.draftGroupName,
                        value: -1,
                    },
                ].concat(list);
            }

            return list;
        },

        hasDockerHosts() {
            return this.$root.dockerHostList?.length > 0;
        },

        dockerHostOptionsList() {
            if (this.hasDockerHosts) {
                return this.$root.dockerHostList.map((host) => {
                    return {
                        label: host.name,
                        value: host.id,
                    };
                });
            } else {
                return [
                    {
                        label: this.$t("noDockerHostMsg"),
                        value: null,
                    },
                ];
            }
        },

        supportsConditions() {
            return this.$root.monitorTypeList[this.monitor.type]?.supportsConditions || false;
        },

        supportedHttpProxyList() {
            return (this.$root.proxyList || []).filter((proxy) => ["http", "https"].includes(proxy.protocol));
        },

        unsupportedHttpProxy() {
            return (this.$root.proxyList || []).find(
                (proxy) => proxy.id === this.monitor.proxyId && !["http", "https"].includes(proxy.protocol)
            );
        },

        /**
         * @this {{ appStore: Parameters<typeof selectableEntries>[0] }}
         * @returns {import("@/util/selectable-entries").SelectableEntries} What a monitor can use
         */
        selectableEntries() {
            return selectableEntries(this.appStore);
        },

        conditionVariables() {
            return this.$root.monitorTypeList[this.monitor.type]?.conditionVariables || [];
        },

        /**
         * The notifications that the server has for the monitor of an edit form
         * @this {{ isEdit: boolean, monitor: { id: number }, $root: { monitorList: Record<number, { notificationIDList: Record<string, boolean> }> } }}
         * @returns {Record<string, boolean> | undefined} Selected notifications by ID
         */
        storedNotificationIDList() {
            return this.isEdit ? this.$root.monitorList[this.monitor.id]?.notificationIDList : undefined;
        },
    },
    watch: {
        /**
         * Selects notifications that were added elsewhere while the form is open. One that the user already switched
         * in the form has a value, which stays.
         * @this {{ monitor: { notificationIDList: Record<string, boolean> } }}
         * @param {Record<string, boolean> | undefined} stored Notifications of the monitor now
         * @param {Record<string, boolean> | undefined} previous Notifications of the monitor before
         * @returns {void}
         */
        storedNotificationIDList(stored, previous) {
            if (!stored || !previous) {
                return;
            }
            const { notificationIDList } = this.monitor;
            for (const id of Object.keys(stored)) {
                if (!(id in previous) && !(id in notificationIDList)) {
                    notificationIDList[id] = true;
                }
            }
        },

        /**
         * Selects the notifications that become a default while the form of a new monitor is open, such as those of
         * another account that logged in. One that the user already switched has a value, which stays.
         * @this {{ isAdd: boolean, isClone: boolean, isLoading: boolean, monitor: { notificationIDList: Record<string, boolean> }, defaultNotificationIDList: () => Record<string, boolean> }}
         * @param {Array<{ id: number }>} list Notifications now
         * @param {Array<{ id: number, isDefault?: boolean }>} previous Notifications before
         * @returns {void}
         */
        "$root.notificationList"(list, previous) {
            if (!(this.isAdd || this.isClone) || this.isLoading) {
                return;
            }
            const wasDefault = new Set(
                previous.filter(({ isDefault }) => isDefault === true).map(({ id }) => String(id))
            );
            const { notificationIDList } = this.monitor;
            for (const id of Object.keys(this.defaultNotificationIDList())) {
                if (!wasDefault.has(id) && !(id in notificationIDList)) {
                    notificationIDList[id] = true;
                }
            }
        },

        "$root.proxyList"() {
            if (this.isAdd && this.awaitsDefaultProxy) {
                this.awaitsDefaultProxy = false;
                this.selectDefaultProxy();
            }
        },

        selectableEntries: {
            /**
             * @this {{ isLoading: boolean, seenEntries: import("@/util/selectable-entries").SelectableEntries | null, clearDeletedSelections: () => void }}
             * @param {import("@/util/selectable-entries").SelectableEntries} entries Entries now
             * @returns {void}
             */
            handler(entries) {
                this.seenEntries = seenEntries(this.seenEntries, entries);
                if (!this.isLoading) {
                    this.clearDeletedSelections();
                }
            },
            immediate: true,
        },

        "$route.fullPath"() {
            // What is on the form belongs to the route before, also when this one was visited earlier.
            this.loadedPath = null;
            this.init();
        },

        // The list follows a login, also the one after a lost connection, which loses what was asked for.
        monitorListReceived(/** @type {boolean} */ received) {
            if (received && this.isLoading) {
                this.init();
            }
        },

        "monitor.interval"(value, oldValue) {
            // Link interval and retryInterval if they are the same value.
            if (this.monitor.retryInterval === oldValue) {
                this.monitor.retryInterval = value;
            }
        },

        "monitor.timeout"(value, oldValue) {
            if (this.monitor.type === "ping") {
                this.finishUpdateInterval();
            } else {
                // keep timeout within 80% range
                if (value && value !== oldValue) {
                    this.monitor.timeout = this.clampTimeout(value);
                }
            }
        },

        "monitor.ping_count"() {
            if (this.monitor.type === "ping") {
                this.finishUpdateInterval();
            }
        },

        "monitor.ping_per_request_timeout"() {
            if (this.monitor.type === "ping") {
                this.finishUpdateInterval();
            }
        },

        showDomainExpiryNotification() {
            this.checkDomain();
        },

        "monitor.hostname"() {
            this.checkDomain();
        },

        "monitor.url"() {
            this.checkDomain();
        },

        "monitor.grpcUrl"() {
            this.checkDomain();
        },

        "monitor.type"(newType) {
            this.checkDomain();

            if (newType === "globalping" && !this.monitor.subtype) {
                this.monitor.subtype = "ping";
            }

            if (newType === "dns" && !this.monitor.dns_resolve_server) {
                this.monitor.dns_resolve_server = "1.1.1.1";
            }

            // Change to websocket-upgrade (override http defaults)
            if (newType === "websocket-upgrade") {
                if (!this.monitor.url || this.monitor.url === defaultValueList.http.url) {
                    this.monitor.url = defaultValueList["websocket-upgrade"].url;
                }
            }

            // Change to http (override websocket-upgrade defaults)
            // Because user may see wss:// and default to http code 1000, which is strange for http monitor.
            if (["http", "keyword", "real-browser"].includes(newType)) {
                replaceWebsocketUrl(this.monitor);
            }

            if (this.monitor.type === "push") {
                if (!this.monitor.pushToken) {
                    // ideally this would require checking if the generated token is already used
                    // it's very unlikely to get a collision though (62^32 ~ 2.27265788 * 10^57 unique tokens)
                    this.monitor.pushToken = genSecret(pushTokenLength);
                }
            }

            // Set default port for DNS if not already defined
            if (!this.monitor.port || this.monitor.port === "53" || this.monitor.port === "1812") {
                if (this.monitor.type === "dns") {
                    this.monitor.port = "53";
                } else if (this.monitor.type === "radius") {
                    this.monitor.port = "1812";
                } else if (this.monitor.type === "snmp") {
                    this.monitor.port = "161";
                } else if (this.monitor.type === "globalping" && this.monitor.subtype === "ping") {
                    this.monitor.port = "80";
                } else {
                    // The server keeps a field that is left out.
                    this.monitor.port = null;
                }
            }

            // Set default SNMP version
            if (!this.monitor.snmpVersion) {
                this.monitor.snmpVersion = "2c";
            }

            // Set default jsonPath
            if (!this.monitor.jsonPath) {
                this.monitor.jsonPath = "$";
            }

            // Set default condition for jsonPathOperator
            if (!this.monitor.jsonPathOperator) {
                this.monitor.jsonPathOperator = "==";
            }

            // Get the game list from server
            if (this.monitor.type === "gamedig") {
                this.$root.getSocket().emit("getGameList", (res) => {
                    if (res.ok) {
                        this.gameList = res.gameList;
                    } else {
                        this.$root.toastError(res.msg);
                    }
                });
            }

            // Set default database connection string if empty or it is a template from another database monitor type
            for (let monitorType in this.connectionStringTemplates) {
                if (this.monitor.type === monitorType) {
                    let isTemplate = false;
                    for (let key in this.connectionStringTemplates) {
                        if (this.monitor.databaseConnectionString === this.connectionStringTemplates[key]) {
                            isTemplate = true;
                            break;
                        }
                    }
                    if (!this.monitor.databaseConnectionString || isTemplate) {
                        this.monitor.databaseConnectionString = this.connectionStringTemplates[monitorType];
                    }
                    break;
                }
            }
        },

        "monitor.subtype"(newSubtype, oldSubtype) {
            if (!oldSubtype && !this.monitor.protocol) {
                if (newSubtype === "ping") {
                    this.monitor.protocol = "ICMP";
                } else if (newSubtype === "dns") {
                    this.monitor.protocol = "UDP";
                } else if (newSubtype === "http") {
                    this.monitor.protocol = null;
                }
            }

            if (!oldSubtype && !this.monitor.port) {
                if (newSubtype === "dns") {
                    this.monitor.port = "53";
                }
            }

            if (newSubtype === "http") {
                if (this.monitor.keyword) {
                    this.responseCheck = "keyword";
                } else if (this.monitor.expectedValue) {
                    this.responseCheck = "json-query";
                } else {
                    this.responseCheck = null;
                }
            }
        },

        responseCheck(newSubtype) {
            // No choice sets undefined: a saved monitor without a response check has replaced the form.
            if (newSubtype === undefined) {
                return;
            }
            if (newSubtype !== "keyword") {
                this.monitor.keyword = null;
            }
            if (newSubtype !== "json-query") {
                this.monitor.expectedValue = null;
            }
        },

        currentGameObject(newGameObject, previousGameObject) {
            if (!this.monitor.port || (previousGameObject && previousGameObject.options.port === this.monitor.port)) {
                this.monitor.port = newGameObject.options.port;
            }
            this.monitor.game = newGameObject.keys[0];
        },

        "monitor.ignoreTls"(newVal) {
            if (newVal) {
                this.monitor.expiryNotification = false;
            }
        },
    },
    mounted() {
        this.init();

        let acceptedStatusCodeOptions = ["100-199", "200-299", "300-399", "400-499", "500-599"];

        let acceptedWebsocketCodeOptions = [];

        let dnsresolvetypeOptions = ["A", "AAAA", "CAA", "CNAME", "MX", "NS", "PTR", "SOA", "SRV", "TXT"];
        const globalpingdnsresolvetypeoptions = [
            "A",
            "AAAA",
            "ANY",
            "CNAME",
            "DNSKEY",
            "DS",
            "HTTPS",
            "MX",
            "NS",
            "NSEC",
            "PTR",
            "RRSIG",
            "SOA",
            "SRV",
            "SVCB",
            "TXT",
        ];

        let kafkaSaslMechanismOptions = ["None", "plain", "scram-sha-256", "scram-sha-512", "aws"];

        for (let i = 100; i <= 999; i++) {
            acceptedStatusCodeOptions.push(i.toString());
        }

        for (let i = 1000; i <= 4999; i++) {
            acceptedWebsocketCodeOptions.push(i.toString());
        }

        this.acceptedWebsocketCodeOptions = acceptedWebsocketCodeOptions;
        this.acceptedStatusCodeOptions = acceptedStatusCodeOptions;
        this.dnsresolvetypeOptions = dnsresolvetypeOptions;
        this.globalpingdnsresolvetypeoptions = globalpingdnsresolvetypeoptions;
        this.kafkaSaslMechanismOptions = kafkaSaslMechanismOptions;
    },
    beforeUnmount() {
        // vue-i18n deletes this.$t on unmount; drop acks that arrive after it.
        this.requestGeneration++;
        this.checkDomainGeneration++;
        clearTimeout(this.checkDomainDebounce);
    },
    methods: {
        /**
         * Set the type that the user chose, with its default timeout and without conditions, whose variables differ.
         * Default status codes follow it, to and from WebSocket Upgrade. A watcher would also run when a saved monitor
         * loads, and replace its values.
         * @param {string} type Chosen monitor type
         * @returns {void}
         */
        changeType(type) {
            const wasWebsocket = this.monitor.type === "websocket-upgrade";
            const isWebsocket = type === "websocket-upgrade";
            this.monitor.type = type;
            this.monitor.timeout = defaultTimeouts[type] ?? monitorDefaults.timeout;
            this.monitor.conditions = [];

            replaceWebsocketUrl(this.monitor);

            if (wasWebsocket !== isWebsocket) {
                const before = defaultValueList[wasWebsocket ? "websocket-upgrade" : "http"].accepted_statuscodes;
                const after = defaultValueList[isWebsocket ? "websocket-upgrade" : "http"].accepted_statuscodes;
                const codes = this.monitor.accepted_statuscodes;

                if (codes?.length === 1 && codes[0] === before[0]) {
                    this.monitor.accepted_statuscodes = [...after];
                }
            }
        },

        /**
         * Set the protocol and port of the Globalping subtype that the user chose. See `changeType`.
         * @param {{ notificationIDList: object, subtype?: string, protocol?: ?string, port?: string }} monitor Monitor
         * of the form, which `v-model` has already given the subtype
         * @returns {void}
         */
        changeSubtype(monitor) {
            if (monitor.subtype === "ping") {
                monitor.protocol = "ICMP";
                monitor.port = "80";
            } else if (monitor.subtype === "dns") {
                monitor.protocol = "UDP";
                monitor.port = "53";
            } else if (monitor.subtype === "http") {
                monitor.protocol = null;
                replaceWebsocketUrl(monitor);
            }
        },

        /**
         * Initialize the edit monitor form
         * @returns {void}
         */
        init() {
            const generation = ++this.requestGeneration;
            this.loadError = null;
            this.unreadableSettings = [];
            if (this.isAdd) {
                this.responseCheck = undefined;
                this.monitor = {
                    ...structuredClone(monitorDefaults),
                    ping_count: 3,
                    ping_numeric: true,
                    packetSize: 56,
                    ping_per_request_timeout: 2,
                };

                this.awaitsDefaultProxy = this.$root.proxyList.length === 0;
                this.selectDefaultProxy();

                Object.assign(this.monitor.notificationIDList, this.defaultNotificationIDList());
            } else if ((this.isEdit || this.isClone) && this.monitorListReceived) {
                // Before the list, its watcher asks.
                this.$root.getSocket().emit("getMonitor", this.$route.params.id, (res) => {
                    if (generation !== this.requestGeneration) {
                        return;
                    }
                    if (res.ok) {
                        if (this.isClone) {
                            // Reset push token for cloned monitors
                            if (res.monitor.type === "push") {
                                res.monitor.pushToken = genSecret(pushTokenLength);
                            }
                        }

                        const { unreadableSettings = [], ...monitor } = res.monitor;
                        for (const name of unreadableSettings) {
                            monitor[name] = emptySetting(name);
                        }
                        this.unreadableSettings = unreadableSettings;
                        this.monitor = monitor;
                        this.responseCheck = undefined;

                        if (this.isClone) {
                            // These belong to the monitor that is cloned, not to the new one.
                            this.monitor.id = undefined;
                            this.monitor.includeSensitiveData = undefined;
                            this.monitor.maintenance = undefined;
                            this.monitor.childrenIDs = undefined;
                            this.monitor.forceInactive = undefined;
                            this.monitor.path = undefined;
                            this.monitor.pathName = undefined;

                            this.monitor.name = this.$t("cloneOf", [this.monitor.name]);
                            this.$refs.tagsManager.newTags = this.monitor.tags.map((monitorTag) => {
                                return {
                                    id: monitorTag.tag_id,
                                    name: monitorTag.name,
                                    color: monitorTag.color,
                                    value: monitorTag.value,
                                    new: true,
                                };
                            });
                            this.monitor.tags = undefined;
                        }

                        if (this.monitor.type === "globalping" && this.monitor.subtype === "http") {
                            if (this.monitor.keyword) {
                                this.responseCheck = "keyword";
                            } else if (this.monitor.expectedValue) {
                                this.responseCheck = "json-query";
                            } else {
                                this.responseCheck = null;
                            }
                        }

                        // Handling for monitors that are created before 1.7.0
                        if (this.monitor.retryInterval === 0) {
                            this.monitor.retryInterval = this.monitor.interval;
                        }
                        // Handling for monitors that are missing/zeroed timeout
                        if (!this.monitor.timeout) {
                            if (this.monitor.type === "ping") {
                                // set to default
                                this.monitor.timeout = 10;
                            } else {
                                this.monitor.timeout = ~~(this.monitor.interval * 8) / 10;
                            }
                        }
                        // The lists can be newer than this reply.
                        this.clearDeletedSelections();
                        this.loadedPath = this.$route.fullPath;
                    } else {
                        this.loadError = res.msgi18n ? this.$t(res.msg) : res.msg;
                        this.loadedPath = null;
                        // Save may have asked about the interval while the reload after an earlier save was running.
                        const refs = /** @type {{ confirmLowIntervalValue: { hide: () => void } }} */ (this.$refs);
                        refs.confirmLowIntervalValue.hide();
                    }
                });
            }

            this.draftGroupName = null;
            this.savedMonitorID = null;
            this.remoteBrowsersEnabled = false;
            this.goneSelections = {};
            this.processing = false;
        },

        /**
         * @this {{ monitor: { proxyId?: number | null }, supportedHttpProxyList: Array<{ id: number, default: boolean }> }}
         * @returns {void}
         */
        selectDefaultProxy() {
            const proxy = this.supportedHttpProxyList.find((proxy) => proxy.default);
            if (proxy && !this.monitor.proxyId) {
                this.monitor.proxyId = proxy.id;
            }
        },

        /**
         * Clears each selected entry that a list had and no longer has.
         * @this {{ appStore: Parameters<typeof selectableEntries>[0], seenEntries: import("@/util/selectable-entries").SelectableEntries | null, remoteBrowsersEnabled: boolean, monitor: Parameters<typeof deletedSelections>[0], goneSelections: Partial<Record<import("@/util/selectable-entries").EntryField, string>> }}
         * @returns {void}
         */
        clearDeletedSelections() {
            const now = selectableEntries(this.appStore);
            for (const { field, name } of deletedSelections(this.monitor, now, this.seenEntries ?? now)) {
                this.monitor[field] = null;
                this.goneSelections[field] = name;
                if (field === "remote_browser") {
                    this.remoteBrowsersEnabled = false;
                }
            }
        },

        /**
         * @this {{ monitor: Parameters<typeof deletedSelections>[0], goneSelections: Partial<Record<import("@/util/selectable-entries").EntryField, string>>, $t: (key: string, values: Array<string>) => string }}
         * @param {import("@/util/selectable-entries").EntryField} field Field of the monitor
         * @returns {string | null} Why nothing is selected, until the user selects another entry
         */
        goneSelection(field) {
            const name = this.goneSelections[field];
            return name !== undefined && this.monitor[field] == null ? this.$t("selectedEntryGone", [name]) : null;
        },

        defaultNotificationIDList() {
            return Object.fromEntries(
                this.$root.notificationList
                    .filter((notification) => notification.isDefault === true)
                    .map((notification) => [notification.id, true])
            );
        },

        labelOfSetting,

        /**
         * Replace a setting that the server could not read with the value of a new monitor
         * @param {string} name Name of the setting
         * @returns {void}
         */
        useDefaultSetting(name) {
            Object.assign(this.monitor, { [name]: initialSetting(name, this.monitor) });
            this.unreadableSettings = this.unreadableSettings.filter((other) => other !== name);
        },

        addKafkaProducerBroker(newBroker) {
            this.monitor.kafkaProducerBrokers.push(newBroker);
        },

        addRabbitmqNode(newNode) {
            this.monitor.rabbitmqNodes.push(newNode);
        },

        /**
         * Validate form input
         * @returns {boolean} Is the form input valid?
         */
        isInputValid() {
            if (this.unreadableSettings.length > 0) {
                toast.error(this.$t("unreadableSettings", [this.unreadableSettingNames]));
                return false;
            }
            if (this.monitor.body && (!this.monitor.httpBodyEncoding || this.monitor.httpBodyEncoding === "json")) {
                try {
                    JSON.parse(this.monitor.body);
                } catch (err) {
                    toast.error(this.$t("BodyInvalidFormatBecause", { error: err.message }));
                    return false;
                }
            }
            if (this.monitor.headers) {
                try {
                    JSON.parse(this.monitor.headers);
                } catch (err) {
                    toast.error(this.$t("HeadersInvalidFormatBecause", { error: err.message }));
                    return false;
                }
            }
            if (this.monitor.type === "docker") {
                if (this.monitor.docker_host == null) {
                    toast.error(this.$t("DockerHostRequired"));
                    return false;
                }
            }

            const missingList = findMissingList(this.monitor);
            if (missingList) {
                toast.error(this.$t(missingList));
                return false;
            }

            if (this.monitor.type === "rabbitmq") {
                if (
                    !this.monitor.rabbitmqNodes.every(
                        (node) => node.startsWith("http://") || node.startsWith("https://")
                    )
                ) {
                    toast.error(this.$t("rabbitmqNodesInvalid"));
                    return false;
                }
            }

            // Validate MQTT WebSocket Path pattern if present
            if (this.monitor.type === "mqtt" && this.monitor.mqttWebsocketPath) {
                const pattern = /^\/[A-Za-z0-9-_&()*+]*$/;
                if (!pattern.test(this.monitor.mqttWebsocketPath)) {
                    toast.error(this.$t("mqttWebsocketPathInvalid"));
                    return false;
                }
            }

            // Validate Globalping location if present
            if (this.monitor.type === "globalping" && this.monitor.location) {
                if (this.monitor.location.includes(",")) {
                    toast.error(this.$t("GlobalpingMultipleLocationsError"));
                    return false;
                }
            }

            // Validate hostname field input for various monitors
            if (
                ["dns", "port", "ping", "steam", "gamedig", "radius", "tailscale-ping", "smtp", "snmp"].includes(
                    this.monitor.type
                ) &&
                this.monitor.hostname
            ) {
                let hostname = this.monitor.hostname.trim();

                if (this.monitor.type === "dns" && this.monitor.dns_resolve_type !== "PTR" && isHostnameIP(hostname)) {
                    toast.error(this.$t("hostnameCannotBeIP"));
                    return false;
                }

                // Root zone "." is valid for DNS but not recognized by hostname label validation
                const isRootZone = this.monitor.type === "dns" && hostname === ".";
                if (
                    !isRootZone &&
                    !isMonitorHostname(hostname, {
                        allowWildcard: this.monitor.type === "dns",
                    }) &&
                    !isHostnameIP(hostname)
                ) {
                    if (this.monitor.type === "dns") {
                        toast.error(this.$t("invalidDNSHostname"));
                    } else {
                        toast.error(this.$t("invalidHostnameOrIP"));
                    }
                    return false;
                }
            }

            // monitor type : url protocol restrictions
            // null is no restriction, as long as it is able to be parsed by new URL()
            const acceptList = {
                http: ["http:", "https:"],
                keyword: ["http:", "https:"],
                "json-query": ["http:", "https:"],
                "websocket-upgrade": ["ws:", "wss:"],
                "real-browser": null,
                mqtt: ["mqtt:", "mqtts:", "ws:", "wss:"],
            };

            if (this.monitor.type in acceptList) {
                const allowedProtocols = acceptList[this.monitor.type];

                try {
                    let url;

                    // Special handling for MQTT, because it was wrongly used hostname field to store the URL.
                    if (this.monitor.type === "mqtt") {
                        url = new URL(this.monitor.hostname);
                    } else {
                        url = new URL(this.monitor.url);
                    }

                    if (allowedProtocols && !allowedProtocols.includes(url.protocol)) {
                        console.log(url);
                        toast.error(this.$t("invalidURL"));
                        return false;
                    }

                    // No empty hostname (mainly for non-http/ws URLs)
                    if (!url.host) {
                        toast.error(this.$t("invalidURL"));
                        return false;
                    }
                } catch (e) {
                    toast.error(this.$t("invalidURL"));
                    return false;
                }
            }

            return true;
        },

        resetToken() {
            this.monitor.pushToken = genSecret(pushTokenLength);
        },

        handleIntervalConfirm() {
            this.lowIntervalConfirmation.confirmed = true;
            this.submit();
        },

        /**
         * Submit the form data for processing
         * @returns {Promise<void>}
         */
        async submit() {
            // The question about a low interval can outlive the form.
            if (this.loadError) {
                return;
            }

            this.processing = true;
            const generation = this.requestGeneration;

            // Check user has confirmed use of low interval value. Only
            // do this if the interval value has changed since last save.
            if (
                this.lowIntervalConfirmation.editedValue &&
                (this.monitor.interval < 20 || this.monitor.retryInterval < 20) &&
                !this.lowIntervalConfirmation.confirmed
            ) {
                // The dialog will then re-call submit
                this.$refs.confirmLowIntervalValue.show();
                this.processing = false;
                return;
            }

            if (!this.monitor.name) {
                this.monitor.name = this.defaultFriendlyName;
            }

            if (!this.isInputValid()) {
                this.processing = false;
                return;
            }

            const selectedProxy = this.supportedHttpProxyList.find((proxy) => proxy.id === this.monitor.proxyId);
            if (this.monitor.ignoreTls && selectedProxy?.protocol === "https") {
                this.$root.toastError(this.$t("httpsProxyIgnoreTlsUnsupported"));
                this.processing = false;
                return;
            }

            this.lowIntervalConfirmation.confirmed = false;
            this.lowIntervalConfirmation.editedValue = false;

            // Beautify the JSON format (only if httpBodyEncoding is not set or === json)
            if (this.monitor.body && (!this.monitor.httpBodyEncoding || this.monitor.httpBodyEncoding === "json")) {
                this.monitor.body = JSON.stringify(JSON.parse(this.monitor.body), null, 4);
            }

            const monitorTypesWithEncodingAllowed = ["http", "keyword", "json-query"];
            if (this.monitor.type && !monitorTypesWithEncodingAllowed.includes(this.monitor.type)) {
                this.monitor.httpBodyEncoding = null;
            }

            if (this.monitor.headers) {
                this.monitor.headers = JSON.stringify(JSON.parse(this.monitor.headers), null, 4);
            }

            if (this.monitor.hostname) {
                this.monitor.hostname = this.monitor.hostname.trim();
            }

            if (this.monitor.url) {
                this.monitor.url = this.monitor.url.trim();
            }

            if (this.monitor.databaseConnectionString) {
                this.monitor.databaseConnectionString = this.monitor.databaseConnectionString.trim();
            }

            if (this.monitor.type === "oracledb") {
                if (this.monitor.basic_auth_user) {
                    this.monitor.basic_auth_user = this.monitor.basic_auth_user.trim();
                }

                if (this.monitor.basic_auth_pass) {
                    this.monitor.basic_auth_pass = this.monitor.basic_auth_pass.trim();
                }
            }

            // The form can change while the server answers. What is saved is what was checked.
            const { monitor, draftGroupName, appStore } = this;
            const checkedMonitor = JSON.stringify(withoutHiddenFields(monitor));
            let { parent } = monitor;
            const draftGroup =
                draftGroupName && parent === -1
                    ? {
                          ...monitorDefaults,
                          type: "group",
                          name: draftGroupName,
                          interval: monitor.interval,
                          timeout: this.clampTimeout(48),
                          notificationIDList: this.defaultNotificationIDList(),
                      }
                    : null;

            const refs =
                /** @type {{ tagsManager: { startAgain: () => void, dropDeletedTags: () => Promise<{ ok: boolean, msg?: string, goneNames: Array<string> }> } }} */ (
                    this.$refs
                );
            // Another client can have deleted the new monitor before all its tags were stored.
            if (
                this.savedMonitorID !== null &&
                appStore.monitorListReceived &&
                appStore.monitorList[this.savedMonitorID] === undefined
            ) {
                this.savedMonitorID = null;
                refs.tagsManager.startAgain();
            }

            // The monitor is stored before its tags, so a deleted one has to stop the save here.
            const tagCheck = await refs.tagsManager.dropDeletedTags();
            if (generation !== this.requestGeneration) {
                return;
            }
            if (!tagCheck.ok || tagCheck.goneNames.length > 0) {
                if (!tagCheck.ok) {
                    appStore.toastRes(tagCheck);
                }
                tagCheck.goneNames.forEach((name) => toast.error(this.$t("selectedEntryGone", [name])));
                this.processing = false;
                return;
            }

            if (draftGroup) {
                const res = await new Promise((resolve) => {
                    this.$root.add(draftGroup, resolve);
                });

                if (generation !== this.requestGeneration) {
                    return;
                }

                if (res.ok) {
                    // A retry after a failed save must use this group instead of creating another
                    this.draftGroupName = null;
                    this.monitor.parent = res.monitorID;
                    parent = res.monitorID;
                } else {
                    this.$root.toastError(res.msg);
                    this.processing = false;
                    return;
                }
            }

            const monitorToSave = withoutDeletedNotifications({ ...JSON.parse(checkedMonitor), parent }, appStore);

            if (this.isAdd || this.isClone) {
                const { savedMonitorID } = this;
                const res = await (savedMonitorID === null
                    ? request("add", [monitorToSave], "add")
                    : request("editMonitor", [{ ...monitorToSave, id: savedMonitorID }], "repeat"));
                if (generation !== this.requestGeneration) {
                    this.$root.toastRes(res);
                    return;
                }

                if (res.ok) {
                    this.savedMonitorID = res.monitorID;
                    const isComplete = await this.$refs.tagsManager.submit(res.monitorID);
                    if (generation !== this.requestGeneration) {
                        return;
                    }
                    this.processing = false;
                    if (!isComplete) {
                        return;
                    }
                    this.$router.push("/dashboard/" + res.monitorID);
                } else {
                    this.processing = false;
                }

                this.$root.toastRes(res);
            } else {
                const tagsManager = this.$refs.tagsManager;
                const monitorID = this.monitor.id;

                request("editMonitor", [monitorToSave], "repeat").then(async (res) => {
                    // Tags go after the monitor, so that a rejected edit stores nothing
                    const isComplete = !res.ok || (await tagsManager.submit(monitorID));
                    if (isComplete) {
                        this.$root.toastRes(res);
                    }
                    if (generation !== this.requestGeneration) {
                        return;
                    }
                    this.processing = false;
                    // A rejected edit keeps what the user typed, and so does a lost one
                    if (res.ok && isComplete) {
                        this.init();
                    }
                });
            }
        },

        /**
         * Added a Notification Event
         * Enable it if the notification is added in EditMonitor.vue
         * @param {number} id ID of notification to add
         * @returns {void}
         */
        addedNotification(id) {
            this.monitor.notificationIDList[id] = true;
        },

        /**
         * Added a Proxy Event
         * Enable it if the proxy is added in EditMonitor.vue
         * @param {number} id ID of proxy to add
         * @returns {void}
         */
        addedProxy(id) {
            if (this.supportedHttpProxyList.some((proxy) => proxy.id === id)) {
                this.monitor.proxyId = id;
            }
        },

        /**
         * Added a Docker Host Event
         * Enable it if the Docker Host is added in EditMonitor.vue
         * @param {number} id ID of docker host
         * @returns {void}
         */
        addedDockerHost(id) {
            this.monitor.docker_host = id;
        },

        /**
         * @this {{ monitor: { remote_browser?: number | null } }}
         * @param {number} id ID of the remote browser that was added from this form
         * @returns {void}
         */
        addedRemoteBrowser(id) {
            this.monitor.remote_browser = id;
        },

        /**
         * Adds a draft group.
         * @param {string} draftGroupName The name of the draft group.
         * @returns {void}
         */
        addedDraftGroup(draftGroupName) {
            this.draftGroupName = draftGroupName;
            this.monitor.parent = -1;
        },

        // Clamp timeout
        clampTimeout(timeout) {
            // limit to 80% of interval, narrowly avoiding epsilon bug
            const maxTimeout = ~~(this.monitor.interval * 8) / 10;
            const clamped = Math.max(0, Math.min(timeout, maxTimeout));

            // 0 will be treated as 80% of interval
            return Number.isFinite(clamped) ? clamped : maxTimeout;
        },

        calculatePingInterval() {
            // If monitor.type is not "ping", simply return the configured interval
            if (this.monitor.type !== "ping") {
                return this.monitor.interval;
            }

            // Calculate the maximum theoretical time needed if every ping request times out
            const theoreticalTotal = this.monitor.ping_count * this.monitor.ping_per_request_timeout;

            // The global timeout (aka deadline) forces ping to terminate, so the effective limit
            // is the smaller value between deadline and theoreticalTotal
            const effectiveLimit = Math.min(this.monitor.timeout, theoreticalTotal);

            // Add a 10% margin to the effective limit to ensure proper handling
            const adjustedLimit = Math.ceil(effectiveLimit * 1.1);

            // If the calculated limit is lower than the minimum allowed interval, use the minimum interval
            if (adjustedLimit < this.minInterval) {
                return this.minInterval;
            }

            return adjustedLimit;
        },

        finishUpdateInterval() {
            if (this.monitor.type === "ping") {
                // Calculate the minimum required interval based on ping configuration
                const calculatedPingInterval = this.calculatePingInterval();

                // If the configured interval is too small, adjust it to the minimum required value
                if (this.monitor.interval < calculatedPingInterval) {
                    this.monitor.interval = calculatedPingInterval;

                    // Notify the user that the interval has been automatically adjusted
                    toast.info(this.$t("pingIntervalAdjustedInfo"));
                }
            } else {
                // Update timeout if it is greater than the clamp timeout
                let clampedValue = this.clampTimeout(this.monitor.interval);
                if (this.monitor.timeout > clampedValue) {
                    this.monitor.timeout = clampedValue;
                }
            }
        },

        // Check Domain
        // Do nothing if not checked
        checkDomain() {
            console.log("checkDomain called");
            if (this.checkDomainDebounce != null) {
                clearTimeout(this.checkDomainDebounce);
            }
            // Only a newer check or unmounting makes a reply stale; an edit save
            // re-runs init() but the reply is still for the URL on the form.
            const generation = ++this.checkDomainGeneration;

            if (!this.showDomainExpiryNotification) {
                this.domainExpiryUnsupportedReason = null;
                return;
            }

            this.checkDomainDebounce = setTimeout(() => {
                const { type, url, hostname, grpcUrl } = this.monitor;
                const data = {
                    type,
                    url,
                    hostname,
                    grpcUrl,
                };

                this.$root.getSocket().emit("checkDomain", data, (res) => {
                    if (generation !== this.checkDomainGeneration) {
                        return;
                    }
                    console.log(data);
                    if (!res.ok) {
                        this.domainExpiryUnsupportedReason = res.msgi18n ? this.$t(res.msg, res.meta) : res.msg;
                    } else {
                        this.domainExpiryUnsupportedReason = null;
                    }
                });
            }, 500);
        },
    },
};
</script>

<style lang="scss" scoped>
@import "../assets/vars.scss";

textarea {
    min-height: 200px;
}
</style>
