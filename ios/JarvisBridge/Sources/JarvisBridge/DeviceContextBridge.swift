import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// Mirrors `DeviceActivityMode` in `src/types.ts` so iPhone Focus Modes,
/// Workout sessions, and CarPlay/Driving states feed Jarvis's Anti-Disturbance Engine.
public enum DeviceActivityMode: String, Codable, Sendable, CaseIterable {
    case idle
    case deepFocus = "deep_focus"
    case driving
    case workout
    case meeting
    case dating
    case sleeping
    case commuting
}

public struct DeviceContextPayload: Codable, Sendable {
    public let mode: DeviceActivityMode
    public let localHour: Int
    public let batteryLevel: Double?
    public let isFocusModeOn: Bool
    public let inCalendarEvent: Bool
    public let source: String

    public init(
        mode: DeviceActivityMode,
        localHour: Int = Calendar.current.component(.hour, from: Date()),
        batteryLevel: Double? = nil,
        isFocusModeOn: Bool = false,
        inCalendarEvent: Bool = false,
        source: String = "ios_app_intent"
    ) {
        self.mode = mode
        self.localHour = localHour
        self.batteryLevel = batteryLevel
        self.isFocusModeOn = isFocusModeOn
        self.inCalendarEvent = inCalendarEvent
        self.source = source
    }
}

/// Mirrors `POST /api/telemetry` so Apple Health sleep hours, workout completion,
/// and calendar meeting density feed Jarvis's Burnout Brake natively from iOS.
public struct LifeTelemetryPayload: Codable, Sendable {
    public let sleepHours: Double?
    public let workoutDone: Bool?
    public let presenceMinutes: Int?
    public let energyScore: Int?
    public let workHours: Double?
    public let meetingCount: Int?
    public let deepWorkMinutes: Int?

    public init(
        sleepHours: Double? = nil,
        workoutDone: Bool? = nil,
        presenceMinutes: Int? = nil,
        energyScore: Int? = nil,
        workHours: Double? = nil,
        meetingCount: Int? = nil,
        deepWorkMinutes: Int? = nil
    ) {
        self.sleepHours = sleepHours
        self.workoutDone = workoutDone
        self.presenceMinutes = presenceMinutes
        self.energyScore = energyScore
        self.workHours = workHours
        self.meetingCount = meetingCount
        self.deepWorkMinutes = deepWorkMinutes
    }
}

public struct BalanceSummary: Codable, Sendable {
    public let mode: String
    public let burnoutBrakeActive: Bool
    public let workLoadScore: Int
    public let lifeVitalityScore: Int
    public let headline: String
    public let guidance: String
}

public struct BalanceSyncResponse: Codable, Sendable {
    public let ok: Bool
    public let balance: BalanceSummary
}

public struct HealthStatusResponse: Codable, Sendable {
    public let ok: Bool
    public let service: String
    public let version: String
    public let llmProvider: String
    public let llmModel: String
}

/// Mirrors `GET /api/herder/handoff` so iOS Lock-Screen Widgets & Shortcuts can
/// surface pending approvals and the one-sentence Cross-Device Handoff brief.
public struct HerderHandoffSession: Codable, Sendable {
    public let id: String
    public let agentKind: String
    public let title: String
    public let status: String
    public let steeredCount: Int
}

public struct HerderHandoffApproval: Codable, Sendable {
    public let id: String
    public let agentKind: String
    public let redactedCommand: String
    public let risk: String
    public let suggestedReason: String
}

public struct HerderHandoffBrief: Codable, Sendable {
    public let generatedAt: String
    public let trustMode: String
    public let headline: String
    public let activeSessions: [HerderHandoffSession]
    public let pendingApprovals: [HerderHandoffApproval]
    public let topFocus: String?
    public let oneLineResumePrompt: String
}

public struct HerderHandoffResponse: Codable, Sendable {
    public let ok: Bool
    public let handoff: HerderHandoffBrief
}

public enum JarvisBridgeError: Error, Sendable {
    case invalidEndpoint
    case httpFailure(statusCode: Int)
}

/// Lightweight native Swift 6 client for syncing iOS device context and Apple Health
/// life telemetry into Jarvis. Designed for App Intents, Focus Filters, and Shortcuts.
public actor JarvisContextClient {
    private let baseURL: URL
    private let apiToken: String?
    private let session: URLSession

    public init(baseURL: URL, apiToken: String? = nil, session: URLSession = .shared) {
        self.baseURL = baseURL
        self.apiToken = apiToken
        self.session = session
    }

    private func makeRequest(path: String, method: String, body: Data? = nil) throws -> URLRequest {
        guard let url = URL(string: path, relativeTo: baseURL) else {
            throw JarvisBridgeError.invalidEndpoint
        }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if let token = apiToken, !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        request.httpBody = body
        return request
    }

    private func execute(_ request: URLRequest) async throws -> Data {
        #if canImport(FoundationNetworking)
        let (data, response): (Data, URLResponse) = try await withCheckedThrowingContinuation { cont in
            let task = session.dataTask(with: request) { data, response, error in
                if let error {
                    cont.resume(throwing: error)
                } else if let data, let response {
                    cont.resume(returning: (data, response))
                } else {
                    cont.resume(throwing: JarvisBridgeError.httpFailure(statusCode: -1))
                }
            }
            task.resume()
        }
        #else
        let (data, response) = try await session.data(for: request)
        #endif
        guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) else {
            let code = (response as? HTTPURLResponse)?.statusCode ?? -1
            throw JarvisBridgeError.httpFailure(statusCode: code)
        }
        return data
    }

    public func syncContext(_ payload: DeviceContextPayload) async throws {
        let body = try JSONEncoder().encode(payload)
        let request = try makeRequest(path: "/api/context", method: "POST", body: body)
        _ = try await execute(request)
    }

    /// Syncs iOS Health / Shortcuts life telemetry and returns updated Burnout Brake state.
    public func syncLifeTelemetry(_ payload: LifeTelemetryPayload) async throws -> BalanceSyncResponse {
        let body = try JSONEncoder().encode(payload)
        let request = try makeRequest(path: "/api/telemetry", method: "POST", body: body)
        let data = try await execute(request)
        return try JSONDecoder().decode(BalanceSyncResponse.self, from: data)
    }

    public func fetchHealthStatus() async throws -> HealthStatusResponse {
        let request = try makeRequest(path: "/api/health", method: "GET")
        let data = try await execute(request)
        return try JSONDecoder().decode(HealthStatusResponse.self, from: data)
    }

    /// Fetches the V2.0 Super-Input-to-Mini-Output cross-device handoff brief for iOS widgets/Shortcuts.
    public func fetchHerderHandoff() async throws -> HerderHandoffResponse {
        let request = try makeRequest(path: "/api/herder/handoff", method: "GET")
        let data = try await execute(request)
        return try JSONDecoder().decode(HerderHandoffResponse.self, from: data)
    }
}
